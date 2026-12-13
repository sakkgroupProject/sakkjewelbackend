const tenantService = require('./tenant.service');
const hrPayrollService = require('./hr-payroll.service');
const ApiResponse = require('../../utils/ApiResponse');
const { asyncHandler } = require('../../middlewares/error.middleware');

const registerShop = asyncHandler(async (req, res) => {
  const result = await tenantService.registerShopTenant(req.body);
  ApiResponse.created(result, 'Shop registered on SAKK JEWEL ERP successfully').send(res);
});

const getMyTenant = asyncHandler(async (req, res) => {
  const tenant = await tenantService.getTenantProfile(req.tenantId);
  ApiResponse.success(tenant, 'Tenant profile fetched').send(res);
});

const updateMyTenant = asyncHandler(async (req, res) => {
  const tenant = await tenantService.updateTenantProfile(req.tenantId, req.body);
  ApiResponse.success(tenant, 'Tenant settings updated').send(res);
});

const getManagementApprovers = asyncHandler(async (req, res) => {
  const approvers = await tenantService.getAuthorizedManagementApprovers(
    req.tenantId,
    req.branchId || req.query.branchId || null
  );
  ApiResponse.success(approvers, 'Authorized management approvers fetched').send(res);
});

const exportMyTenant = asyncHandler(async (req, res) => {
  const payload = await tenantService.exportTenantData(req.tenantId);
  ApiResponse.success(payload, 'Tenant data export generated').send(res);
});

const createSupportTicket = asyncHandler(async (req, res) => {
  const ticket = await tenantService.createSupportTicket(req.tenantId, req.user.id, req.body);
  ApiResponse.created(ticket, 'Support ticket created').send(res);
});

const listSupportTickets = asyncHandler(async (req, res) => {
  const tickets = await tenantService.listTenantSupportTickets(req.tenantId);
  ApiResponse.success(tickets, 'Support tickets fetched').send(res);
});

const markAttendance = asyncHandler(async (req, res) => {
  const row = await hrPayrollService.markAttendance(req.tenantId, req.branchId || req.body.storeId || null, req.body);
  ApiResponse.success(row, 'Attendance recorded').send(res);
});

const listAttendance = asyncHandler(async (req, res) => {
  const rows = await hrPayrollService.listAttendance(req.tenantId, req.query.month || null);
  ApiResponse.success(rows, 'Attendance fetched').send(res);
});

const requestLeave = asyncHandler(async (req, res) => {
  const row = await hrPayrollService.requestLeave(req.tenantId, req.body.userId || req.user.id, req.body);
  ApiResponse.created(row, 'Leave request submitted').send(res);
});

const reviewLeave = asyncHandler(async (req, res) => {
  const row = await hrPayrollService.reviewLeave(req.tenantId, req.params.id, req.body, req.user.id);
  ApiResponse.success(row, `Leave ${row.status}`).send(res);
});

const listLeaves = asyncHandler(async (req, res) => {
  const rows = await hrPayrollService.listLeaves(req.tenantId);
  ApiResponse.success(rows, 'Leave requests fetched').send(res);
});

const setSalesTarget = asyncHandler(async (req, res) => {
  const row = await hrPayrollService.setSalesTarget(req.tenantId, req.branchId || req.body.storeId || null, req.body);
  ApiResponse.success(row, 'Sales target saved').send(res);
});

const listSalesTargets = asyncHandler(async (req, res) => {
  const rows = await hrPayrollService.listSalesTargets(req.tenantId, req.query.month || null);
  ApiResponse.success(rows, 'Sales targets & attainment fetched').send(res);
});

const processPayrollRun = asyncHandler(async (req, res) => {
  const run = await hrPayrollService.processPayrollRun(req.tenantId, req.branchId || req.body.storeId || null, req.body, req.user.id);
  ApiResponse.created(run, 'Payroll processed and posted to Accounting GL').send(res);
});

const listPayrollRuns = asyncHandler(async (req, res) => {
  const rows = await hrPayrollService.listPayrollRuns(req.tenantId, req.query.month || null);
  ApiResponse.success(rows, 'Payroll runs fetched').send(res);
});

module.exports = {
  registerShop,
  getMyTenant,
  updateMyTenant,
  getManagementApprovers,
  exportMyTenant,
  createSupportTicket,
  listSupportTickets,
  markAttendance,
  listAttendance,
  requestLeave,
  reviewLeave,
  listLeaves,
  setSalesTarget,
  listSalesTargets,
  processPayrollRun,
  listPayrollRuns
};
