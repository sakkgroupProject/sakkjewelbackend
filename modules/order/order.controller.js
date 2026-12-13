const orderService = require('./order.service');
const ApiResponse = require('../../utils/ApiResponse');
const ApiError = require('../../utils/ApiError');
const { resolveEffectivePermissions } = require('../../middlewares/rbac.middleware');
const { PERMISSIONS } = require('../../utils/constants');
const { asyncHandler } = require('../../middlewares/error.middleware');

const createOrder = asyncHandler(async (req, res) => {
  const order = await orderService.createOrder(
    req.user.id,
    req.body,
    req.tenantId,
    req.branchId || req.user.homeBranchId || null
  );
  ApiResponse.created(order, 'Order created successfully').send(res);
});

const getUserOrders = asyncHandler(async (req, res) => {
  const result = await orderService.getUserOrders(req.user.id, req.query, req.tenantId);
  ApiResponse.paginated(result.orders, result.page, result.limit, result.total).send(res);
});

const getOrder = asyncHandler(async (req, res) => {
  const order = await orderService.getOrderById(req.params.id, req.user.id, req.tenantId);
  ApiResponse.success(order, 'Order fetched successfully').send(res);
});

const cancelOrder = asyncHandler(async (req, res) => {
  const { reason } = req.body;
  const order = await orderService.cancelOrder(req.params.id, req.user.id, reason, req.tenantId);
  ApiResponse.success(order, 'Order cancelled successfully').send(res);
});

const returnOrder = asyncHandler(async (req, res) => {
  if (req.user.role !== 'user') {
    const perms = resolveEffectivePermissions(req);
    if (!perms.includes(PERMISSIONS.ORDER_REFUND)) {
      throw ApiError.forbidden('Permission required to process customer order returns');
    }
  }
  const result = await orderService.returnOnlineOrder(
    req.params.id,
    req.user.id,
    {
      ...(req.body || {}),
      customerOnlyUserId: req.user.role === 'user' ? req.user.id : null
    },
    req.tenantId
  );
  ApiResponse.success(result, 'Online order returned with GST Credit Note & stock QC').send(res);
});

const verifyPrice = asyncHandler(async (req, res) => {
  const result = await orderService.verifyPrice(req.body.items, req.tenantId);
  ApiResponse.success(result, 'Price verified successfully').send(res);
});

const deleteOrder = asyncHandler(async (req, res) => {
  await orderService.deleteOrder(req.params.id, req.user.id, req.tenantId);
  ApiResponse.success(null, 'Order deleted successfully').send(res);
});

const downloadBulkInvoices = asyncHandler(async (req, res) => {
  const { orderIds = [] } = req.body || {};
  const isAdmin = req.user.role !== 'user';
  const zipBuffer = await orderService.generateBulkInvoicesZip(
    orderIds,
    req.user.id,
    isAdmin,
    req.tenantId
  );
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', 'attachment; filename="orders-invoices.zip"');
  res.status(200).send(zipBuffer);
});

module.exports = {
  createOrder,
  verifyPrice,
  getUserOrders,
  getOrder,
  cancelOrder,
  returnOrder,
  deleteOrder,
  downloadBulkInvoices
};
