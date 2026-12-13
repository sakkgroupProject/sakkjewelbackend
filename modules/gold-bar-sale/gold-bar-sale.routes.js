const express = require('express');
const router = express.Router();
const goldBarSaleController = require('./gold-bar-sale.controller');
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
  requireFeature('gold_bar_sales')
);

router.post('/', resolveBranchContext({ required: true }), checkPermission(PERMISSIONS.POS_BILLING), goldBarSaleController.creategoldBarSale);
router.get('/', checkAnyPermission([PERMISSIONS.POS_BILLING, PERMISSIONS.ORDER_VIEW_STORE, PERMISSIONS.ORDER_VIEW_ALL]), goldBarSaleController.getgoldBarSales);
router.get('/:id', checkAnyPermission([PERMISSIONS.POS_BILLING, PERMISSIONS.ORDER_VIEW_STORE, PERMISSIONS.ORDER_VIEW_ALL]), goldBarSaleController.getgoldBarSaleById);
router.patch('/:id', checkAnyPermission([PERMISSIONS.ORDER_MODIFY, PERMISSIONS.ORDER_STATUS_UPDATE]), goldBarSaleController.updategoldBarSale);
router.delete('/:id', checkPermission(PERMISSIONS.ORDER_CANCEL), goldBarSaleController.deletegoldBarSale);

module.exports = router;
