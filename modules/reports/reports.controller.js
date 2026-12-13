const reportsService = require('./reports.service');
const ApiResponse = require('../../utils/ApiResponse');
const { asyncHandler } = require('../../middlewares/error.middleware');

const getGSTSummary = asyncHandler(async (req, res) => {
  const storeId = req.branchId || null;
  if (!storeId && !req.membership?.canAccessAllBranches) {
    return ApiResponse.error('Branch / Shop ID is required', 400).send(res);
  }
  const { startDate, endDate } = req.query;
  const summary = await reportsService.getGSTSummary(req.tenantId, storeId, startDate, endDate);
  ApiResponse.success(summary, 'GST Summary fetched successfully').send(res);
});

const getStockValuation = asyncHandler(async (req, res) => {
  const storeId = req.branchId || null;
  const valuation = await reportsService.getStockValuation(req.tenantId, storeId, req.shopCode);
  ApiResponse.success(valuation, 'Stock Valuation fetched successfully').send(res);
});

const getCustomerDues = asyncHandler(async (req, res) => {
  const dues = await reportsService.getCustomerDues(req.tenantId);
  ApiResponse.success(dues, 'Customer Dues fetched successfully').send(res);
});

const getGSTR1 = asyncHandler(async (req, res) => {
  const result = await reportsService.getGSTR1Report(
    req.tenantId,
    req.branchId || req.query.storeId || null,
    req.query.startDate,
    req.query.endDate
  );
  ApiResponse.success(result, 'GSTR-1 data prepared').send(res);
});

const getGSTR3B = asyncHandler(async (req, res) => {
  const result = await reportsService.getGSTR3BReport(
    req.tenantId,
    req.branchId || req.query.storeId || null,
    req.query.startDate,
    req.query.endDate
  );
  ApiResponse.success(result, 'GSTR-3B summary prepared').send(res);
});

const getStockAging = asyncHandler(async (req, res) => {
  const result = await reportsService.getStockAgingReport(req.tenantId, req.branchId || req.query.storeId || null);
  ApiResponse.success(result, 'Stock aging report fetched').send(res);
});

const getCustomerGoldStatement = asyncHandler(async (req, res) => {
  const result = await reportsService.getCustomerGoldStatement(req.tenantId, req.params.customerId);
  if (!result) return ApiResponse.error('Customer not found', 404).send(res);
  ApiResponse.success(result, 'Customer Gold Purchase Statement fetched').send(res);
});

const getCommissions = asyncHandler(async (req, res) => {
  const result = await reportsService.getSalespersonCommissions(
    req.tenantId,
    req.branchId || req.query.storeId || null,
    req.query.startDate,
    req.query.endDate,
    req.query.ratePercent
  );
  ApiResponse.success(result, 'Salesperson commissions calculated').send(res);
});

const getDualInventoryReconciliation = asyncHandler(async (req, res) => {
  const result = await reportsService.getDualInventoryReconciliation(
    req.tenantId,
    req.branchId || req.query.storeId || null
  );
  ApiResponse.success(result, 'Dual physical vs fine-gold inventory reconciliation fetched').send(res);
});

const getBiInsights = asyncHandler(async (req, res) => {
  const result = await reportsService.getBusinessIntelligenceInsights(
    req.tenantId,
    req.branchId || req.query.storeId || null
  );
  ApiResponse.success(result, 'Business intelligence insights generated').send(res);
});

module.exports = {
  getGSTSummary,
  getGSTR1,
  getGSTR3B,
  getStockAging,
  getCustomerGoldStatement,
  getStockValuation,
  getCustomerDues,
  getCommissions,
  getDualInventoryReconciliation,
  getBiInsights
};
