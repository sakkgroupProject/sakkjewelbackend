const storeService = require('./store.service');
const ApiResponse = require('../../utils/ApiResponse');
const { asyncHandler } = require('../../middlewares/error.middleware');

const createStore = asyncHandler(async (req, res) => {
  const store = await storeService.createStore(req.tenantId, req.body, req.user.id);
  ApiResponse.created(store, 'Branch created successfully').send(res);
});

const getAllStores = asyncHandler(async (req, res) => {
  const stores = await storeService.getAllStores(req.tenantId, req.membership, req.query);
  ApiResponse.success(stores, 'Branches fetched successfully').send(res);
});

const getStoreByShopId = asyncHandler(async (req, res) => {
  const store = await storeService.getStoreByShopId(req.tenantId, req.params.shopId);
  if (!store) {
    return ApiResponse.error('Branch not found', 404).send(res);
  }
  ApiResponse.success(store, 'Branch fetched successfully').send(res);
});

const updateStore = asyncHandler(async (req, res) => {
  const store = await storeService.updateStore(req.tenantId, req.params.id, req.body);
  if (!store) {
    return ApiResponse.error('Branch not found', 404).send(res);
  }
  ApiResponse.success(store, 'Branch updated successfully').send(res);
});

const deleteStore = asyncHandler(async (req, res) => {
  await storeService.deleteStore(req.tenantId, req.params.id, req.user.id);
  ApiResponse.success(null, 'Branch closed successfully').send(res);
});

module.exports = {
  createStore,
  getAllStores,
  getStoreByShopId,
  updateStore,
  deleteStore
};
