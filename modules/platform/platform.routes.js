const express = require('express');
const router = express.Router();
const platformController = require('./platform.controller');
const { authenticatePlatform, requirePlatformRole } = require('../../middlewares/platformAuth.middleware');
const { PLATFORM_ROLES } = require('../../utils/constants');
const { authLimiter } = require('../../middlewares/rateLimiter.middleware');

router.post('/auth/login', authLimiter, platformController.login);

router.use(authenticatePlatform);

router.get('/overview', platformController.getOverview);
router.get('/tenants', platformController.listTenants);
router.get('/tenants/:id', platformController.getTenantDetails);
router.patch(
  '/tenants/:id/status',
  requirePlatformRole(PLATFORM_ROLES.PLATFORM_SUPER_ADMIN, PLATFORM_ROLES.SUBSCRIPTION_MANAGER),
  platformController.updateTenantStatus
);
router.post(
  '/tenants/:id/subscription',
  requirePlatformRole(PLATFORM_ROLES.PLATFORM_SUPER_ADMIN, PLATFORM_ROLES.SUBSCRIPTION_MANAGER),
  platformController.assignSubscription
);

router.get('/plans', platformController.listPlans);
router.post(
  '/plans',
  requirePlatformRole(PLATFORM_ROLES.PLATFORM_SUPER_ADMIN, PLATFORM_ROLES.SUBSCRIPTION_MANAGER),
  platformController.upsertPlan
);
router.put(
  '/plans/:id',
  requirePlatformRole(PLATFORM_ROLES.PLATFORM_SUPER_ADMIN, PLATFORM_ROLES.SUBSCRIPTION_MANAGER),
  platformController.upsertPlan
);

router.get('/features', platformController.listFeatures);
router.get(
  '/invoices',
  requirePlatformRole(PLATFORM_ROLES.PLATFORM_SUPER_ADMIN, PLATFORM_ROLES.PLATFORM_FINANCE, PLATFORM_ROLES.SUBSCRIPTION_MANAGER),
  platformController.listInvoices
);
router.get(
  '/audit-logs',
  requirePlatformRole(PLATFORM_ROLES.PLATFORM_SUPER_ADMIN),
  platformController.listAuditLogs
);

// Support Tickets, Automated Backups, System Health & Failed Payment Recovery
router.get('/support-tickets', platformController.listSupportTickets);
router.post('/support-tickets/:id/reply', platformController.replySupportTicket);
router.get('/backups', requirePlatformRole(PLATFORM_ROLES.PLATFORM_SUPER_ADMIN), platformController.listBackups);
router.post('/backups', requirePlatformRole(PLATFORM_ROLES.PLATFORM_SUPER_ADMIN), platformController.createBackup);
router.post('/backups/:id/restore', requirePlatformRole(PLATFORM_ROLES.PLATFORM_SUPER_ADMIN), platformController.restoreBackup);
router.get('/system-health', platformController.getSystemHealth);
router.post(
  '/subscriptions/retry-failed',
  requirePlatformRole(PLATFORM_ROLES.PLATFORM_SUPER_ADMIN, PLATFORM_ROLES.SUBSCRIPTION_MANAGER),
  platformController.retryFailedSubscriptions
);

module.exports = router;
