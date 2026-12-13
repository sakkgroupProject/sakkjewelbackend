const prisma = require('./prisma');

const withTenantContext = async (tenantId, fn, options = {}) => {
  if (!tenantId) {
    throw new Error('Tenant context is required for tenant-scoped database operation');
  }
  if (typeof prisma.withTenantContext === 'function') {
    return await prisma.withTenantContext(tenantId, fn, options);
  }
  return await prisma.$transaction(fn, options);
};

const withPlatformContext = async (fn, options = {}) => {
  if (typeof prisma.withPlatformContext === 'function') {
    return await prisma.withPlatformContext(fn, options);
  }
  return await prisma.$transaction(fn, options);
};

module.exports = {
  prisma,
  withTenantContext,
  withPlatformContext,
  runWithTenantRls: prisma.runWithTenantRls,
  runWithPlatformRls: prisma.runWithPlatformRls
};
