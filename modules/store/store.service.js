const branchService = require('../branch/branch.service');
const prisma = require('../../config/prisma');

/**
 * Store service delegates to tenant-isolated Branch service while keeping
 * backwards-compatible function signatures for legacy callers.
 */
const createStore = async (tenantId, storeData, performedById = null) => {
  return await branchService.createBranch(tenantId, storeData, performedById);
};

const getAllStores = async (tenantId, membership = null, filter = {}) => {
  const branches = await branchService.listAuthorizedBranches(tenantId, membership);
  return branches.filter((b) => {
    if (filter.status && b.status !== filter.status) return false;
    if (filter.city && b.city !== filter.city) return false;
    return true;
  });
};

const getStoreByShopId = async (tenantId, shop_id) => {
  return await prisma.store.findFirst({
    where: {
      tenantId,
      OR: [{ shop_id }, { id: shop_id }]
    },
    include: {
      manager: { select: { name: true, email: true, phone: true } },
      invoiceSettings: true
    }
  });
};

const updateStore = async (tenantId, id, updateData) => {
  return await branchService.updateBranch(tenantId, id, updateData);
};

const deleteStore = async (tenantId, id, performedById = null) => {
  return await branchService.closeBranch(tenantId, id, performedById);
};

module.exports = {
  createStore,
  getAllStores,
  getStoreByShopId,
  updateStore,
  deleteStore
};
