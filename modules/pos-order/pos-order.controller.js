const posOrderService = require('./pos-order.service');
const showroomFlowsService = require('./showroom-flows.service');
const ApiResponse = require('../../utils/ApiResponse');
const ApiError = require('../../utils/ApiError');
const { asyncHandler } = require('../../middlewares/error.middleware');

const createOrder = asyncHandler(async (req, res) => {
  const orderData = {
    ...req.body,
    tenantId: req.tenantId,
    storeId: req.branchId,
    shop_id: req.shopCode || req.headers['x-shop-id'] || req.body.shop_id,
    billedBy: req.user.id
  };

  if (!orderData.storeId && !orderData.shop_id) {
    throw new ApiError(400, 'Branch / Shop ID is required');
  }

  const order = await posOrderService.createOrder(orderData);
  ApiResponse.created(order, 'Order created successfully').send(res);
});

const getStoreOrders = asyncHandler(async (req, res) => {
  const branchIdOrCode = req.branchId || req.headers['x-shop-id'] || req.query.shop_id;
  if (!branchIdOrCode && !req.membership?.canAccessAllBranches) {
    throw new ApiError(400, 'Branch / Shop ID is required');
  }
  const orders = await posOrderService.getStoreOrders(branchIdOrCode, req.query, req.tenantId);
  ApiResponse.success(orders, 'Orders fetched successfully').send(res);
});

const getOrderById = asyncHandler(async (req, res) => {
  const order = await posOrderService.getOrderById(req.params.id, undefined, req.tenantId);
  if (!order) {
    throw new ApiError(404, 'Order not found');
  }
  ApiResponse.success(order, 'Order fetched successfully').send(res);
});

const getStoreAnalytics = asyncHandler(async (req, res) => {
  let shop_id = req.branchId || req.headers['x-shop-id'] || req.query.shop_id;
  if (shop_id === 'all' || shop_id === 'undefined' || !shop_id) {
    if (!req.membership?.canAccessAllBranches && req.membership?.primaryBranchId) {
      shop_id = req.membership.primaryBranchId;
    } else {
      shop_id = null;
    }
  }
  let { startDate, endDate, includeOnline } = req.query;
  if (!startDate || !endDate) {
    startDate = new Date(0).toISOString();
    const now = new Date();
    now.setHours(23, 59, 59, 999);
    endDate = now.toISOString();
  }
  const analytics = await posOrderService.getStoreAnalytics(shop_id, startDate, endDate, includeOnline === 'true', req.tenantId);
  ApiResponse.success(analytics, 'Analytics fetched successfully').send(res);
});

const processReturn = asyncHandler(async (req, res) => {
  const orderId = req.params.id;
  const returnData = req.body;

  if (!returnData.items || returnData.items.length === 0) {
    throw new ApiError(400, 'No items provided for return');
  }

  const order = await posOrderService.processReturn(orderId, returnData, req.user.id, req.tenantId);
  ApiResponse.success(order, 'Return processed successfully').send(res);
});

const calculateCart = asyncHandler(async (req, res) => {
  const { items, storeId, lockedGoldRate, creditMemoId, memoId, creditMemoIds, memoIds, schemeId, schemeIds, schemeRef, schemeRefs } = req.body;

  if (!items || !Array.isArray(items)) {
    throw new ApiError(400, 'Items array is required');
  }

  const memoRefs = creditMemoIds || memoIds || creditMemoId || memoId;
  const activeSchemeRefs = schemeRefs || schemeIds || schemeId || schemeRef;
  const calculatedCart = await posOrderService.calculateCartPrice(
    items,
    req.branchId || storeId,
    lockedGoldRate,
    memoRefs,
    activeSchemeRefs,
    req.tenantId
  );
  ApiResponse.success(calculatedCart, 'Cart calculated successfully').send(res);
});

const updateOrder = asyncHandler(async (req, res) => {
  const orderData = {
    ...req.body,
    tenantId: req.tenantId,
    storeId: req.branchId,
    billedBy: req.user.id,
    shop_id: req.shopCode || req.headers['x-shop-id'] || req.body.shop_id
  };

  if (!orderData.storeId && !orderData.shop_id) {
    throw new ApiError(400, 'Branch / Shop ID is required');
  }

  const order = await posOrderService.updateOrder(req.params.id, orderData);
  ApiResponse.success(order, 'Order updated successfully').send(res);
});

const checkUtr = asyncHandler(async (req, res) => {
  const { utr } = req.query;
  if (!utr) {
    throw new ApiError(400, 'UTR parameter is required');
  }
  const result = await posOrderService.checkUtrAvailability(utr, req.tenantId);
  ApiResponse.success(result, 'UTR verification result').send(res);
});

const releaseReturnQC = asyncHandler(async (req, res) => {
  const result = await posOrderService.releaseReturnQC(req.params.returnId, req.body || {}, req.user.id, req.tenantId);
  ApiResponse.success(result, 'Return QC outcome recorded').send(res);
});

const cancelOrder = asyncHandler(async (req, res) => {
  const result = await posOrderService.cancelPosOrder(req.params.id, req.body?.reason, req.user.id, req.tenantId);
  ApiResponse.success(result, 'POS Order cancelled and reversed').send(res);
});

const listReturns = asyncHandler(async (req, res) => {
  const result = await posOrderService.listReturns(req.tenantId, {
    ...req.query,
    storeId: req.branchId || req.query.storeId
  });
  ApiResponse.success(result, 'Sales returns fetched').send(res);
});

const listShowroomMemos = asyncHandler(async (req, res) => {
  const result = await showroomFlowsService.listShowroomMemos(
    req.tenantId,
    req.branchId || req.query.storeId || null,
    req.query.memoType || null
  );
  ApiResponse.success(result, 'Showroom memos fetched').send(res);
});

const createShowroomMemo = asyncHandler(async (req, res) => {
  const result = await showroomFlowsService.createShowroomMemo(
    req.tenantId,
    req.branchId || req.body.storeId,
    req.body,
    req.user.id
  );
  ApiResponse.created(result, 'Showroom memo created').send(res);
});

const returnShowroomMemo = asyncHandler(async (req, res) => {
  const result = await showroomFlowsService.returnShowroomMemoItems(
    req.tenantId,
    req.params.memoId,
    req.body,
    req.user.id
  );
  ApiResponse.success(result, 'Memo items returned to sellable stock').send(res);
});

const convertShowroomMemo = asyncHandler(async (req, res) => {
  const result = await showroomFlowsService.convertMemoToSale(
    req.tenantId,
    req.params.memoId,
    req.body,
    req.user.id
  );
  ApiResponse.created(result, 'Showroom memo converted to POS Invoice').send(res);
});

const listGiftVouchers = asyncHandler(async (req, res) => {
  const result = await showroomFlowsService.listGiftVouchers(req.tenantId);
  ApiResponse.success(result, 'Gift vouchers fetched').send(res);
});

const issueGiftVoucher = asyncHandler(async (req, res) => {
  const result = await showroomFlowsService.issueGiftVoucher(
    req.tenantId,
    req.branchId || req.body.storeId || null,
    req.body,
    req.user.id
  );
  ApiResponse.created(result, 'Gift voucher issued').send(res);
});

const verifyGiftVoucher = asyncHandler(async (req, res) => {
  const result = await showroomFlowsService.verifyGiftVoucher(req.tenantId, req.params.code);
  ApiResponse.success(result, 'Gift voucher verified').send(res);
});

module.exports = {
  createOrder,
  updateOrder,
  getStoreOrders,
  getOrderById,
  getStoreAnalytics,
  processReturn,
  releaseReturnQC,
  cancelOrder,
  listReturns,
  calculateCart,
  checkUtr,
  listShowroomMemos,
  createShowroomMemo,
  returnShowroomMemo,
  convertShowroomMemo,
  listGiftVouchers,
  issueGiftVoucher,
  verifyGiftVoucher
};
