const express = require('express');
const router = express.Router();
const posOrderController = require('./pos-order.controller');
const { authenticate } = require('../../middlewares/auth.middleware');
const { resolveTenantContext } = require('../../middlewares/tenantContext.middleware');
const { resolveBranchContext } = require('../../middlewares/branchAccess.middleware');
const { requireActiveSubscription, requireFeature } = require('../../middlewares/subscriptionGuard.middleware');
const { checkPermission, checkAnyPermission } = require('../../middlewares/rbac.middleware');
const { PERMISSIONS } = require('../../utils/constants');
const validate = require('../../middlewares/validate.middleware');
const erpVal = require('../../validations/erp.validation');

router.use(authenticate, resolveTenantContext, requireActiveSubscription({ allowReadOnly: true }), requireFeature('pos'));

router.post(
  '/',
  resolveBranchContext({ required: true }),
  checkPermission(PERMISSIONS.POS_BILLING),
  validate(erpVal.createPosOrder),
  posOrderController.createOrder
);
router.post(
  '/calculate-cart',
  resolveBranchContext({ required: false }),
  checkPermission(PERMISSIONS.POS_BILLING),
  validate(erpVal.calculatePosCart),
  posOrderController.calculateCart
);
router.get(
  '/store',
  resolveBranchContext({ required: false }),
  checkAnyPermission([PERMISSIONS.POS_BILLING, PERMISSIONS.ORDER_VIEW_STORE, PERMISSIONS.ORDER_VIEW_ALL, PERMISSIONS.VIEW_STORE_REPORTS]),
  posOrderController.getStoreOrders
);
router.get(
  '/',
  resolveBranchContext({ required: false }),
  checkAnyPermission([PERMISSIONS.POS_BILLING, PERMISSIONS.ORDER_VIEW_STORE, PERMISSIONS.ORDER_VIEW_ALL, PERMISSIONS.VIEW_STORE_REPORTS]),
  posOrderController.getStoreOrders
);
router.get(
  '/analytics',
  resolveBranchContext({ required: false }),
  checkAnyPermission([PERMISSIONS.VIEW_STORE_REPORTS, PERMISSIONS.VIEW_GLOBAL_REPORTS, PERMISSIONS.REPORTS_BRANCH_VIEW, PERMISSIONS.REPORTS_ALL_BRANCHES_VIEW, PERMISSIONS.POS_BILLING]),
  posOrderController.getStoreAnalytics
);
router.get(
  '/check-utr',
  checkPermission(PERMISSIONS.POS_BILLING),
  posOrderController.checkUtr
);
router.get(
  '/returns',
  resolveBranchContext({ required: false }),
  checkAnyPermission([PERMISSIONS.ORDER_REFUND, PERMISSIONS.BILLING_REFUND, PERMISSIONS.ORDER_VIEW_STORE, PERMISSIONS.ORDER_VIEW_ALL]),
  posOrderController.listReturns
);
router.post(
  '/returns/:returnId/qc',
  resolveBranchContext({ required: false }),
  checkAnyPermission([PERMISSIONS.ORDER_REFUND, PERMISSIONS.BILLING_REFUND, PERMISSIONS.STOCK_MANAGE]),
  validate(erpVal.releaseReturnQC),
  posOrderController.releaseReturnQC
);
router.get(
  '/memos',
  resolveBranchContext({ required: false }),
  checkAnyPermission([PERMISSIONS.POS_BILLING, PERMISSIONS.ORDER_VIEW_STORE, PERMISSIONS.ORDER_VIEW_ALL, PERMISSIONS.STOCK_MANAGE]),
  posOrderController.listShowroomMemos
);
router.post(
  '/memos',
  resolveBranchContext({ required: true }),
  checkAnyPermission([PERMISSIONS.POS_BILLING, PERMISSIONS.STOCK_MANAGE]),
  validate(erpVal.createShowroomMemo),
  posOrderController.createShowroomMemo
);
router.post(
  '/memos/:memoId/return',
  resolveBranchContext({ required: false }),
  checkAnyPermission([PERMISSIONS.POS_BILLING, PERMISSIONS.STOCK_MANAGE]),
  posOrderController.returnShowroomMemo
);
router.post(
  '/memos/:memoId/convert',
  resolveBranchContext({ required: false }),
  checkPermission(PERMISSIONS.POS_BILLING),
  posOrderController.convertShowroomMemo
);
router.get(
  '/gift-vouchers',
  checkAnyPermission([PERMISSIONS.POS_BILLING, PERMISSIONS.ORDER_VIEW_STORE, PERMISSIONS.ORDER_VIEW_ALL]),
  posOrderController.listGiftVouchers
);
router.post(
  '/gift-vouchers',
  resolveBranchContext({ required: false }),
  checkPermission(PERMISSIONS.POS_BILLING),
  validate(erpVal.issueGiftVoucher),
  posOrderController.issueGiftVoucher
);
router.get(
  '/gift-vouchers/verify/:code',
  checkPermission(PERMISSIONS.POS_BILLING),
  posOrderController.verifyGiftVoucher
);
router.get(
  '/:id',
  checkAnyPermission([PERMISSIONS.POS_BILLING, PERMISSIONS.ORDER_VIEW_STORE, PERMISSIONS.ORDER_VIEW_ALL]),
  posOrderController.getOrderById
);
router.put(
  '/:id',
  resolveBranchContext({ required: true }),
  checkAnyPermission([PERMISSIONS.ORDER_MODIFY, PERMISSIONS.POS_OVERRIDE_BILL, PERMISSIONS.POS_BILLING]),
  validate(erpVal.updatePosOrder),
  posOrderController.updateOrder
);
router.post(
  '/:id/cancel',
  resolveBranchContext({ required: false }),
  checkAnyPermission([PERMISSIONS.BILLING_CANCEL, PERMISSIONS.ORDER_CANCEL]),
  validate(erpVal.cancelPosOrder),
  posOrderController.cancelOrder
);
router.post(
  '/:id/return',
  resolveBranchContext({ required: false }),
  checkAnyPermission([PERMISSIONS.ORDER_REFUND, PERMISSIONS.BILLING_REFUND]),
  validate(erpVal.processPosReturn),
  posOrderController.processReturn
);

module.exports = router;
