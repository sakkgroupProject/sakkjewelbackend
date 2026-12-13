const express = require('express');
const router = express.Router();
const auditController = require('./audit.controller');
const { authenticate } = require('../../middlewares/auth.middleware');
const { resolveTenantContext } = require('../../middlewares/tenantContext.middleware');
const { checkAnyPermission } = require('../../middlewares/rbac.middleware');
const { requireActiveSubscription } = require('../../middlewares/subscriptionGuard.middleware');
const { PERMISSIONS } = require('../../utils/constants');

const { resolveBranchContext } = require('../../middlewares/branchAccess.middleware');

router.use(authenticate, resolveTenantContext, requireActiveSubscription({ allowReadOnly: true }));

router.get('/', checkAnyPermission([PERMISSIONS.VIEW_AUDIT_LOGS, PERMISSIONS.VIEW_GLOBAL_REPORTS]), auditController.getGlobalAudits);
router.get('/product/:productId', checkAnyPermission([PERMISSIONS.VIEW_AUDIT_LOGS, PERMISSIONS.VIEW_GLOBAL_REPORTS]), auditController.getProductAudits);

router.get('/stock-sessions', resolveBranchContext({ required: false }), checkAnyPermission([PERMISSIONS.STOCK_AUDIT, PERMISSIONS.STOCK_MANAGE]), auditController.listStockAudits);
router.post('/stock-sessions', resolveBranchContext({ required: true }), checkAnyPermission([PERMISSIONS.STOCK_AUDIT, PERMISSIONS.STOCK_MANAGE]), auditController.startStockAudit);
router.get('/stock-sessions/:id', checkAnyPermission([PERMISSIONS.STOCK_AUDIT, PERMISSIONS.STOCK_MANAGE]), auditController.getStockAuditById);
router.delete('/stock-sessions/:id', checkAnyPermission([PERMISSIONS.STOCK_AUDIT, PERMISSIONS.STOCK_OVERRIDE]), auditController.cancelStockAudit);
router.post('/stock-sessions/:id/counts', checkAnyPermission([PERMISSIONS.STOCK_AUDIT, PERMISSIONS.STOCK_MANAGE]), auditController.submitStockAuditCounts);
router.post('/stock-sessions/:id/approve', checkAnyPermission([PERMISSIONS.STOCK_AUDIT, PERMISSIONS.STOCK_OVERRIDE]), auditController.approveStockAudit);

router.get('/hallmarking/batches', resolveBranchContext({ required: false }), checkAnyPermission([PERMISSIONS.STOCK_MANAGE, PERMISSIONS.STOCK_AUDIT]), auditController.listHallmarkBatches);
router.post('/hallmarking/batches', resolveBranchContext({ required: false }), checkAnyPermission([PERMISSIONS.STOCK_MANAGE, PERMISSIONS.STOCK_AUDIT]), auditController.createHallmarkBatch);
router.post('/hallmarking/batches/:id/complete', checkAnyPermission([PERMISSIONS.STOCK_MANAGE, PERMISSIONS.STOCK_AUDIT]), auditController.completeHallmarkBatch);
router.get('/hallmarking/verify/:code', checkAnyPermission([PERMISSIONS.STOCK_MANAGE, PERMISSIONS.STOCK_AUDIT, PERMISSIONS.POS_BILLING]), auditController.verifyProductHuid);

module.exports = router;
