const platformService = require('./platform.service');
const ApiResponse = require('../../utils/ApiResponse');
const { asyncHandler } = require('../../middlewares/error.middleware');

const login = asyncHandler(async (req, res) => {
  const result = await platformService.platformLogin(req.body.email, req.body.password);
  ApiResponse.success(result, 'Platform login successful').send(res);
});

const getOverview = asyncHandler(async (req, res) => {
  const data = await platformService.getOverview();
  ApiResponse.success(data, 'Platform overview fetched').send(res);
});

const listTenants = asyncHandler(async (req, res) => {
  const data = await platformService.listTenants(req.query);
  ApiResponse.paginated(data.items, data.page, data.limit, data.total, 'Tenants fetched').send(res);
});

const getTenantDetails = asyncHandler(async (req, res) => {
  const data = await platformService.getTenantDetails(req.platformUser.id, req.params.id, req.query.reason);
  ApiResponse.success(data, 'Tenant details fetched').send(res);
});

const updateTenantStatus = asyncHandler(async (req, res) => {
  const data = await platformService.updateTenantStatus(
    req.platformUser.id,
    req.params.id,
    req.body.status,
    req.body.reason
  );
  ApiResponse.success(data, 'Tenant status updated').send(res);
});

const assignSubscription = asyncHandler(async (req, res) => {
  const data = await platformService.assignTenantSubscription(
    req.platformUser.id,
    req.params.id,
    req.body
  );
  ApiResponse.success(data, 'Tenant subscription updated').send(res);
});

const listPlans = asyncHandler(async (req, res) => {
  const data = await platformService.listPlans();
  ApiResponse.success(data, 'Plans fetched').send(res);
});

const upsertPlan = asyncHandler(async (req, res) => {
  const payload = { ...(req.body || {}), ...(req.params.id ? { id: req.params.id } : {}) };
  const data = await platformService.upsertPlan(req.platformUser.id, payload);
  ApiResponse.success(data, 'Subscription plan saved').send(res);
});

const listFeatures = asyncHandler(async (req, res) => {
  const data = await platformService.listFeatures();
  ApiResponse.success(data, 'Feature modules fetched').send(res);
});

const listInvoices = asyncHandler(async (req, res) => {
  const data = await platformService.listPlatformInvoices();
  ApiResponse.success(data, 'Platform subscription invoices fetched').send(res);
});

const listAuditLogs = asyncHandler(async (req, res) => {
  const data = await platformService.listPlatformAuditLogs();
  ApiResponse.success(data, 'Platform audit logs fetched').send(res);
});

const listSupportTickets = asyncHandler(async (req, res) => {
  const data = await platformService.listSupportTickets(req.query.status || null);
  ApiResponse.success(data, 'Support tickets fetched').send(res);
});

const replySupportTicket = asyncHandler(async (req, res) => {
  const data = await platformService.replySupportTicket(req.platformUser.id, req.params.id, req.body || {});
  ApiResponse.success(data, 'Support ticket updated').send(res);
});

const createBackup = asyncHandler(async (req, res) => {
  const data = await platformService.createBackupSnapshot(req.platformUser.id, req.body || {});
  ApiResponse.created(data, 'Backup snapshot created').send(res);
});

const listBackups = asyncHandler(async (req, res) => {
  const data = await platformService.listBackups();
  ApiResponse.success(data, 'Backup logs fetched').send(res);
});

const restoreBackup = asyncHandler(async (req, res) => {
  const data = await platformService.verifyAndRestoreBackup(req.platformUser.id, req.params.id, req.body || {});
  ApiResponse.success(data, 'Backup integrity verified & restore check completed').send(res);
});

const getSystemHealth = asyncHandler(async (req, res) => {
  const data = await platformService.getSystemHealthMetrics();
  ApiResponse.success(data, 'System health metrics fetched').send(res);
});

const retryFailedSubscriptions = asyncHandler(async (req, res) => {
  const data = await platformService.retryFailedSubscriptions(req.platformUser.id);
  ApiResponse.success(data, 'Failed subscription recovery batch processed').send(res);
});

const listStaff = asyncHandler(async (req, res) => {
  const data = await platformService.listPlatformUsers();
  ApiResponse.success(data, 'Platform team fetched').send(res);
});

const createStaff = asyncHandler(async (req, res) => {
  const data = await platformService.createPlatformUser(req.platformUser.id, req.body || {});
  ApiResponse.created(data, 'Platform team member created').send(res);
});

const updateStaff = asyncHandler(async (req, res) => {
  const data = await platformService.updatePlatformUser(req.platformUser.id, req.params.id, req.body || {});
  ApiResponse.success(data, 'Platform team member updated').send(res);
});

module.exports = {
  login,
  getOverview,
  listTenants,
  getTenantDetails,
  updateTenantStatus,
  assignSubscription,
  listPlans,
  upsertPlan,
  listFeatures,
  listInvoices,
  listAuditLogs,
  listSupportTickets,
  replySupportTicket,
  createBackup,
  listBackups,
  restoreBackup,
  getSystemHealth,
  retryFailedSubscriptions,
  listStaff,
  createStaff,
  updateStaff
};
