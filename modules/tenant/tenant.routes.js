const express = require('express');
const router = express.Router();
const tenantController = require('./tenant.controller');
const { authenticate } = require('../../middlewares/auth.middleware');
const { resolveTenantContext } = require('../../middlewares/tenantContext.middleware');
const { resolveBranchContext } = require('../../middlewares/branchAccess.middleware');
const { checkPermission } = require('../../middlewares/rbac.middleware');
const { PERMISSIONS } = require('../../utils/constants');
const { authLimiter } = require('../../middlewares/rateLimiter.middleware');

// Public self-service shop onboarding
router.post('/register', authLimiter, tenantController.registerShop);

// Authenticated tenant endpoints
router.use(authenticate, resolveTenantContext);

router.get('/me', tenantController.getMyTenant);
router.get('/export', checkPermission(PERMISSIONS.CONFIGURE_GLOBAL_SETTINGS), tenantController.exportMyTenant);
router.put('/me', checkPermission(PERMISSIONS.CONFIGURE_GLOBAL_SETTINGS), tenantController.updateMyTenant);
router.get('/approvers', resolveBranchContext({ required: false }), tenantController.getManagementApprovers);
router.get('/support-tickets', tenantController.listSupportTickets);
router.post('/support-tickets', tenantController.createSupportTicket);

// HR Attendance, Leaves, Salesperson Targets & Payroll
router.get('/hr/attendance', resolveBranchContext({ required: false }), checkPermission(PERMISSIONS.MANAGE_EMPLOYEES), tenantController.listAttendance);
router.post('/hr/attendance', resolveBranchContext({ required: false }), checkPermission(PERMISSIONS.MANAGE_EMPLOYEES), tenantController.markAttendance);
router.get('/hr/leaves', checkPermission(PERMISSIONS.MANAGE_EMPLOYEES), tenantController.listLeaves);
router.post('/hr/leaves', tenantController.requestLeave);
router.patch('/hr/leaves/:id', checkPermission(PERMISSIONS.MANAGE_EMPLOYEES), tenantController.reviewLeave);
router.get('/hr/targets', resolveBranchContext({ required: false }), checkPermission(PERMISSIONS.MANAGE_EMPLOYEES), tenantController.listSalesTargets);
router.post('/hr/targets', resolveBranchContext({ required: false }), checkPermission(PERMISSIONS.MANAGE_EMPLOYEES), tenantController.setSalesTarget);
router.get('/hr/payroll', resolveBranchContext({ required: false }), checkPermission(PERMISSIONS.MANAGE_EMPLOYEES), tenantController.listPayrollRuns);
router.post('/hr/payroll', resolveBranchContext({ required: false }), checkPermission(PERMISSIONS.MANAGE_EMPLOYEES), tenantController.processPayrollRun);

module.exports = router;
