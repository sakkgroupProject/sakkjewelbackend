const express = require('express');
const router = express.Router();
const imitationSaleController = require('./imitation-sale.controller');
const { authenticate } = require('../../middlewares/auth.middleware');
const { resolveTenantContext } = require('../../middlewares/tenantContext.middleware');
const { resolveBranchContext } = require('../../middlewares/branchAccess.middleware');
const { requireActiveSubscription, requireFeature } = require('../../middlewares/subscriptionGuard.middleware');
const { checkPermission, checkAnyPermission } = require('../../middlewares/rbac.middleware');
const { PERMISSIONS } = require('../../utils/constants');

router.use(
  authenticate,
  resolveTenantContext,
  resolveBranchContext({ required: false }),
  requireActiveSubscription({ allowReadOnly: true }),
  requireFeature('imitation_sales')
);

router.post('/', resolveBranchContext({ required: true }), checkPermission(PERMISSIONS.POS_BILLING), imitationSaleController.createImitationSale);
router.get('/', checkAnyPermission([PERMISSIONS.POS_BILLING, PERMISSIONS.ORDER_VIEW_STORE, PERMISSIONS.ORDER_VIEW_ALL]), imitationSaleController.getImitationSales);
router.get('/:id', checkAnyPermission([PERMISSIONS.POS_BILLING, PERMISSIONS.ORDER_VIEW_STORE, PERMISSIONS.ORDER_VIEW_ALL]), imitationSaleController.getImitationSaleById);
router.put('/:id', checkAnyPermission([PERMISSIONS.ORDER_MODIFY, PERMISSIONS.ORDER_STATUS_UPDATE]), imitationSaleController.updateImitationSale);
router.delete('/:id', checkPermission(PERMISSIONS.ORDER_CANCEL), imitationSaleController.deleteImitationSale);

module.exports = router;
