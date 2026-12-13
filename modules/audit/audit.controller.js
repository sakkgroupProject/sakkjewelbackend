const auditService = require('./audit.service');
const stockAuditService = require('./stock-audit.service');
const hallmarkingService = require('./hallmarking.service');
const { asyncHandler } = require('../../middlewares/error.middleware');
const ApiResponse = require('../../utils/ApiResponse');

const getGlobalAudits = asyncHandler(async (req, res) => {
  const filters = { tenantId: req.tenantId };
  if (req.query.type) filters.type = req.query.type;
  if (req.query.action) filters.action = req.query.action;
  if (req.query.search) filters.search = req.query.search;
  if (req.query.startDate) filters.startDate = req.query.startDate;
  if (req.query.endDate) filters.endDate = req.query.endDate;

  const { page, limit } = req.query;
  const result = await auditService.getGlobalAudits(filters, { page, limit });

  ApiResponse.paginated(
    result.logs,
    result.page,
    result.limit,
    result.total,
    'Global audit logs fetched successfully'
  ).send(res);
});

const getProductAudits = asyncHandler(async (req, res) => {
  const logs = await auditService.getProductAudits(req.params.productId, req.tenantId);
  ApiResponse.success(logs, 'Product audit trail fetched').send(res);
});

const startStockAudit = asyncHandler(async (req, res) => {
  const result = await stockAuditService.startStockAudit(
    req.tenantId,
    req.branchId || req.body.storeId,
    req.user.id,
    req.body.notes
  );
  ApiResponse.created(result, 'Physical stock audit session started').send(res);
});

const submitStockAuditCounts = asyncHandler(async (req, res) => {
  const result = await stockAuditService.submitStockAuditCounts(
    req.tenantId,
    req.params.id,
    req.body.counts || []
  );
  ApiResponse.success(result, 'Stock audit counts submitted').send(res);
});

const approveStockAudit = asyncHandler(async (req, res) => {
  const result = await stockAuditService.approveStockAudit(req.tenantId, req.params.id, req.body || {}, req.user.id);
  ApiResponse.success(result, 'Stock audit reconciled').send(res);
});

const listStockAudits = asyncHandler(async (req, res) => {
  const result = await stockAuditService.listStockAudits(req.tenantId, req.branchId || req.query.storeId || null);
  ApiResponse.success(result, 'Stock audits fetched').send(res);
});

const getStockAuditById = asyncHandler(async (req, res) => {
  const result = await stockAuditService.getStockAuditById(req.tenantId, req.params.id);
  ApiResponse.success(result, 'Stock audit session fetched').send(res);
});

const cancelStockAudit = asyncHandler(async (req, res) => {
  const result = await stockAuditService.cancelStockAudit(req.tenantId, req.params.id);
  ApiResponse.success(result, 'Stock audit session cancelled').send(res);
});

const listHallmarkBatches = asyncHandler(async (req, res) => {
  const result = await hallmarkingService.listHallmarkBatches(req.tenantId, req.branchId || req.query.storeId || null);
  ApiResponse.success(result, 'Hallmark batches fetched').send(res);
});

const createHallmarkBatch = asyncHandler(async (req, res) => {
  const result = await hallmarkingService.createHallmarkBatch(
    req.tenantId,
    req.branchId || req.body.storeId || null,
    req.body,
    req.user.id
  );
  ApiResponse.created(result, 'AHC Hallmarking batch created').send(res);
});

const completeHallmarkBatch = asyncHandler(async (req, res) => {
  const result = await hallmarkingService.completeHallmarkBatch(
    req.tenantId,
    req.params.id,
    req.body,
    req.user.id
  );
  ApiResponse.success(result, 'BIS Hallmarking results recorded').send(res);
});

const verifyProductHuid = asyncHandler(async (req, res) => {
  const result = await hallmarkingService.verifyProductHuid(req.tenantId, req.params.code);
  ApiResponse.success(result, 'HUID verification check completed').send(res);
});

module.exports = {
  getGlobalAudits,
  getProductAudits,
  startStockAudit,
  submitStockAuditCounts,
  approveStockAudit,
  listStockAudits,
  getStockAuditById,
  cancelStockAudit,
  listHallmarkBatches,
  createHallmarkBatch,
  completeHallmarkBatch,
  verifyProductHuid
};
