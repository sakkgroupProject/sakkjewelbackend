const prisma = require('../config/prisma');
const ApiError = require('../utils/ApiError');

const TENANT_CTX_TTL = 15; // seconds (metadata cache when Redis configured; membership always live)

const getSafeCacheHelper = () => {
  try {
    return require('../config/redis')?.cacheHelper || null;
  } catch {
    return null;
  }
};

const invalidateTenantContextCache = async (tenantId) => {
  if (!tenantId) return;
  const ch = getSafeCacheHelper();
  if (ch) await ch.del(`tenant_ctx:${tenantId}`).catch(() => { });
};

/**
 * Resolves and enforces Tenant Context strictly from the authenticated user's
 * verified JWT and database membership. Never trusts client-supplied tenantId.
 */
const resolveTenantContext = async (req, res, next) => {
  try {
    if (!req.user || !req.user.id) {
      throw ApiError.unauthorized('Authentication required');
    }

    const tenantId = req.user.tenantId;
    if (!tenantId) {
      throw ApiError.forbidden('User is not associated with any registered jewellery shop tenant');
    }

    // Reject spoofed tenant headers if client attempted to pass a mismatched tenantId
    const headerTenantId = req.headers['x-tenant-id'];
    if (headerTenantId && headerTenantId !== tenantId) {
      throw ApiError.forbidden('Cross-tenant access denied');
    }

    const useCache = Boolean(process.env.REDIS_HOST) && process.env.DISABLE_TENANT_CACHE !== 'true';
    const cacheKey = `tenant_ctx:${tenantId}`;
    const cacheHelper = useCache ? getSafeCacheHelper() : null;

    const runInTenantTx = async (fn) => {
      if (typeof prisma.withTenantContext === 'function') {
        return await prisma.withTenantContext(tenantId, fn);
      }
      return await fn(prisma);
    };

    let tenant = cacheHelper ? await cacheHelper.get(cacheKey).catch(() => null) : null;
    if (!tenant) {
      tenant = await runInTenantTx((tx) =>
        tx.tenant.findUnique({
          where: { id: tenantId },
          include: {
            settings: true,
            subscription: {
              include: { plan: true }
            }
          }
        })
      );
      if (tenant && cacheHelper) {
        await cacheHelper.set(cacheKey, tenant, TENANT_CTX_TTL).catch(() => { });
      }
    }

    if (!tenant) {
      throw ApiError.forbidden('Tenant account not found');
    }

    if (tenant.status === 'archived') {
      throw ApiError.forbidden('This shop account has been archived');
    }

    let membership = null;
    if (req.user.role !== 'user') {
      membership = await runInTenantTx((tx) =>
        tx.tenantMembership.findUnique({
          where: {
            tenantId_userId: {
              tenantId: tenant.id,
              userId: req.user.id
            }
          },
          include: {
            tenantRole: true,
            primaryBranch: true
          }
        })
      );

      if (!membership || !membership.isActive || membership.terminatedAt) {
        throw ApiError.forbidden('Your staff access to this shop has been revoked or deactivated');
      }
    }

    req.tenantId = tenant.id;
    req.tenant = tenant;
    req.subscription = tenant.subscription || null;
    req.membership = membership;

    if (typeof prisma.runWithTenantRls === 'function') {
      return prisma.runWithTenantRls(tenant.id, () => next());
    }
    next();
  } catch (error) {
    next(error);
  }
};

module.exports = { resolveTenantContext, invalidateTenantContextCache };
