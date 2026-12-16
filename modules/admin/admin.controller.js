const fs = require('fs');
const adminService = require('./admin.service');
const ApiResponse = require('../../utils/ApiResponse');
const { asyncHandler } = require('../../middlewares/error.middleware');
const ApiError = require('../../utils/ApiError');
const financeService = require('./finance.service');
const { parseDateRangeFilter } = require('../../utils/dateRange');

const adjustLoyaltyPoints = asyncHandler(async (req, res) => {
  const { points, reason } = req.body;
  const user = await adminService.adjustLoyaltyPoints(req.params.id, points, reason, req.tenantId);
  ApiResponse.success(user, 'Loyalty points adjusted successfully').send(res);
});

const getDashboard = asyncHandler(async (req, res) => {
  const shopId = req.shopCode || req.query.shopId || null;
  const stats = await adminService.getDashboardStats(shopId, req.tenantId, req.branchId);
  ApiResponse.success(stats, 'Dashboard stats fetched').send(res);
});

const getAllOrders = asyncHandler(async (req, res) => {
  const { page = 1, limit = 20, search, status, shop_id, startDate, endDate, ...otherFilters } = req.query;
  const filters = {
    ...otherFilters,
    tenantId: req.tenantId
  };

  const dateFilter = parseDateRangeFilter(startDate, endDate);
  if (dateFilter) filters.createdAt = dateFilter;

  if (req.branchId && !req.membership?.canAccessAllBranches) {
    filters.shop_id = req.branchId;
  } else if (shop_id && shop_id !== 'all') {
    filters.shop_id = req.branchId || shop_id;
  }

  if (status && status !== 'all') {
    filters.orderStatus = status;
  }

  if (search) {
    const uuidRegex = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
    if (uuidRegex.test(search)) {
      filters.id = search;
    } else {
      filters.search = search;
    }
  }

  const result = await adminService.getAllOrders(filters, {
    page: parseInt(page, 10),
    limit: parseInt(limit, 10)
  });

  ApiResponse.paginated(result.orders, result.page, result.limit, result.total).send(res);
});

const updateOrderStatus = asyncHandler(async (req, res) => {
  const { status, note } = req.body;
  const order = await adminService.updateOrderStatus(req.params.id, status, note, req.tenantId, req.user.id);
  ApiResponse.success(order, 'Order status updated').send(res);
});

const updateOrderDetails = asyncHandler(async (req, res) => {
  const order = await adminService.updateOrderDetails(req.params.id, req.body, req.tenantId);
  ApiResponse.success(order, 'Order details updated').send(res);
});

const deleteOrder = asyncHandler(async (req, res) => {
  await adminService.deleteOrder(req.params.id, req.user.id, req.tenantId);
  ApiResponse.success(null, 'Order deleted successfully').send(res);
});

const getAllUsers = asyncHandler(async (req, res) => {
  const { page = 1, limit = 20, role, isActive, search } = req.query;

  const filters = { tenantId: req.tenantId };
  if (role === 'staff' || role === 'employee' || role === 'non_user') {
    filters.role = { notIn: ['user', 'USER', 'customer'] };
  } else if (role && role !== 'all') {
    filters.role = role;
  }
  if (isActive !== undefined) filters.isActive = isActive === 'true';

  if (search) {
    filters.OR = [
      { name: { contains: search, mode: 'insensitive' } },
      { email: { contains: search, mode: 'insensitive' } },
      { phone: { contains: search, mode: 'insensitive' } }
    ];
  }

  const result = await adminService.getAllUsers(filters, { page, limit });
  ApiResponse.paginated(result.users, result.page, result.limit, result.total).send(res);
});

const getUserDetails = asyncHandler(async (req, res) => {
  const userStats = await adminService.getUserDetails(req.params.id, req.tenantId);
  ApiResponse.success(userStats, 'User details fetched successfully').send(res);
});

const updateEmployee = asyncHandler(async (req, res) => {
  const user = await adminService.updateEmployee(req.params.id, req.body, req.user.role, req.tenantId);
  ApiResponse.success(user, 'Employee updated successfully').send(res);
});

const toggleUserStatus = asyncHandler(async (req, res) => {
  const user = await adminService.toggleUserStatus(req.params.id, req.user.role, req.tenantId);
  ApiResponse.success(user, 'User status updated').send(res);
});

const updateUserRole = asyncHandler(async (req, res) => {
  const { role } = req.body;
  const user = await adminService.updateUserRole(req.params.id, role, req.user.role, req.tenantId);
  ApiResponse.success(user, 'User role updated').send(res);
});

const deleteUser = asyncHandler(async (req, res) => {
  await adminService.deleteUser(req.params.id, req.user.role, req.tenantId);
  ApiResponse.success(null, 'User deleted successfully').send(res);
});

const getStockAnalytics = asyncHandler(async (req, res) => {
  const stats = await adminService.getStockAnalytics(req.tenantId, req.shopCode);
  ApiResponse.success(stats, 'Stock analytics fetched').send(res);
});

const getSalesReports = asyncHandler(async (req, res) => {
  const { period, shopId } = req.query;
  const reports = await adminService.getSalesReports(period || 'monthly', req.branchId || shopId || null, req.tenantId);
  ApiResponse.success(reports, 'Sales reports fetched').send(res);
});

const getStockList = asyncHandler(async (req, res) => {
  const { page = 1, limit = 20, search, category, status } = req.query;
  const result = await adminService.getStockList({
    page,
    limit,
    search,
    category,
    status,
    tenantId: req.tenantId,
    shopCode: req.shopCode
  });
  ApiResponse.paginated(result.products, result.page, result.limit, result.total).send(res);
});

const exportProducts = asyncHandler(async (req, res) => {
  const csvContent = await adminService.exportProductsToCSV(req.tenantId);
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename=products_export_${Date.now()}.csv`);
  res.status(200).send(csvContent);
});

const importProducts = asyncHandler(async (req, res) => {
  if (!req.file) {
    throw ApiError.badRequest('Please upload a CSV file');
  }
  try {
    const result = await adminService.importProductsFromCSV(req.file.path, req.tenantId, req.shopCode);
    ApiResponse.success(result, 'Bulk import completed').send(res);
  } finally {
    if (req.file?.path && fs.existsSync(req.file.path)) {
      fs.unlink(req.file.path, () => {});
    }
  }
});

const createEmployee = asyncHandler(async (req, res) => {
  const employee = await adminService.createEmployee(req.body, req.user.role, req.tenantId, req.branchId);
  ApiResponse.success(employee, 'Employee created successfully').send(res);
});

const getGrossProfit = asyncHandler(async (req, res) => {
  const { startDate, endDate } = req.query;
  if (!startDate || !endDate) {
    throw ApiError.badRequest('StartDate and EndDate are required (YYYY-MM-DD)');
  }
  const profitData = await financeService.calculateGrossProfit(startDate, endDate, req.tenantId, req.branchId);
  ApiResponse.success(profitData, 'Gross profit analytics fetched').send(res);
});

const getInventoryValue = asyncHandler(async (req, res) => {
  const valueData = await financeService.calculateInventoryValue(req.tenantId, req.shopCode);
  ApiResponse.success(valueData, 'Total inventory valuation fetched').send(res);
});

const adjustStock = asyncHandler(async (req, res) => {
  const { productId, quantityChange, notes } = req.body;
  if (quantityChange === 0) {
    throw ApiError.badRequest('Quantity change cannot be zero');
  }
  const product = await adminService.adjustStock(productId, quantityChange, req.user.id, notes, req.tenantId, req.branchId);
  ApiResponse.success(product, 'Inventory adjusted successfully').send(res);
});

module.exports = {
  getDashboard,
  getAllOrders,
  updateOrderStatus,
  updateOrderDetails,
  deleteOrder,
  getAllUsers,
  getUserDetails,
  toggleUserStatus,
  updateUserRole,
  getStockAnalytics,
  getSalesReports,
  getStockList,
  exportProducts,
  importProducts,
  updateEmployee,
  adjustLoyaltyPoints,
  createEmployee,
  deleteUser,
  getGrossProfit,
  getInventoryValue,
  adjustStock
};
