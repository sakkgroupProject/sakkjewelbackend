const express = require('express');
const repairController = require('./repair.controller');
const { authenticate } = require('../../middlewares/auth.middleware');
const { resolveTenantContext } = require('../../middlewares/tenantContext.middleware');
const { resolveBranchContext } = require('../../middlewares/branchAccess.middleware');
const { requireActiveSubscription, requireFeature } = require('../../middlewares/subscriptionGuard.middleware');
const { checkAnyPermission } = require('../../middlewares/rbac.middleware');
const { PERMISSIONS } = require('../../utils/constants');

const router = express.Router();

const REPAIR_VIEW_PERMS = [
  PERMISSIONS.POS_BILLING,
  PERMISSIONS.BILLING_CREATE,
  PERMISSIONS.ORDER_VIEW_STORE,
  PERMISSIONS.ORDER_VIEW_ALL,
  PERMISSIONS.STOCK_MANAGE
];
const REPAIR_EDIT_PERMS = [
  PERMISSIONS.POS_BILLING,
  PERMISSIONS.BILLING_CREATE,
  PERMISSIONS.ORDER_MODIFY,
  PERMISSIONS.ORDER_STATUS_UPDATE,
  PERMISSIONS.STOCK_MANAGE
];
const REPAIR_DELETE_PERMS = [
  PERMISSIONS.ORDER_CANCEL,
  PERMISSIONS.BILLING_CANCEL,
  PERMISSIONS.MANAGE_BRANCH_SETTINGS,
  PERMISSIONS.CONFIGURE_GLOBAL_SETTINGS
];

router.use(
  authenticate,
  resolveTenantContext,
  resolveBranchContext({ required: false }),
  requireActiveSubscription({ allowReadOnly: true }),
  requireFeature('repairs')
);

router.get('/my-repairs', repairController.getMyRepairs);

// Internal Store Stock Repair Routes
router.post('/internal', checkAnyPermission(REPAIR_EDIT_PERMS), repairController.createInternalRepair);
router.post('/:id/internal-receive', checkAnyPermission(REPAIR_EDIT_PERMS), repairController.receiveInternalRepair);
router.post('/product/:productId/receive', checkAnyPermission(REPAIR_EDIT_PERMS), repairController.receiveProductFromRepair);

// POS and Admin Routes
router
  .route('/')
  .get(checkAnyPermission(REPAIR_VIEW_PERMS), repairController.getAllRepairs)
  .post(checkAnyPermission(REPAIR_EDIT_PERMS), repairController.createRepair);

router
  .route('/:id')
  .get(checkAnyPermission(REPAIR_VIEW_PERMS), repairController.getRepair)
  .put(checkAnyPermission(REPAIR_EDIT_PERMS), repairController.updateRepair)
  .delete(checkAnyPermission(REPAIR_DELETE_PERMS), repairController.deleteRepair);

module.exports = router;
