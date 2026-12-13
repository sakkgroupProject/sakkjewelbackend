const prisma = require('../config/prisma');
const ApiError = require('../utils/ApiError');

/**
 * Validates branch access for the current tenant user.
 * Ensures a branch always belongs to req.tenantId AND the user is authorized for it.
 */
const resolveBranchContext = ({ required = false } = {}) => {
  return async (req, res, next) => {
    try {
      const tenantId = req.tenantId || req.user?.tenantId;
      if (!tenantId) {
        throw ApiError.forbidden('Tenant context is required before resolving branch');
      }

      const rawBranchIdentifier =
        req.headers['x-shop-id'] ||
        req.headers['x-branch-id'] ||
        req.params?.shop_id ||
        req.params?.shopId ||
        req.query?.storeId ||
        req.query?.shop_id ||
        req.body?.storeId ||
        req.body?.shop_id ||
        req.membership?.primaryBranchId ||
        null;

      if (!rawBranchIdentifier) {
        if (required) {
          throw ApiError.badRequest('Branch selection is required (x-shop-id header or storeId)');
        }
        return next();
      }

      const branch = await prisma.store.findFirst({
        where: {
          tenantId,
          OR: [
            { id: String(rawBranchIdentifier) },
            { shop_id: String(rawBranchIdentifier) }
          ]
        },
        include: {
          invoiceSettings: true
        }
      });

      if (!branch) {
        throw ApiError.forbidden('Branch not found or does not belong to your shop');
      }

      if (branch.status === 'closed' || !branch.isActive) {
        // Allow GET historical reads for closed branches, block new operational writes
        if (req.method !== 'GET') {
          throw ApiError.forbidden(`Branch "${branch.name}" is inactive or closed for new transactions`);
        }
      }

      // Check membership branch authorization for non-owner staff
      if (req.membership && !req.membership.canAccessAllBranches) {
        const allowedIds = new Set([
          ...(req.membership.authorizedBranchIds || []),
          ...(req.membership.primaryBranchId ? [req.membership.primaryBranchId] : [])
        ]);
        if (!allowedIds.has(branch.id)) {
          throw ApiError.forbidden(`You do not have permission to access branch "${branch.name}"`);
        }
      }

      req.branch = branch;
      req.branchId = branch.id;
      req.shopCode = branch.shop_id;

      next();
    } catch (error) {
      next(error);
    }
  };
};

module.exports = { resolveBranchContext };
