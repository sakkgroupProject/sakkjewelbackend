const express = require('express');
const router = express.Router();
const creditMemoController = require('./creditMemo.controller');
const { authenticate } = require('../../middlewares/auth.middleware');
const { resolveTenantContext } = require('../../middlewares/tenantContext.middleware');
const { resolveBranchContext } = require('../../middlewares/branchAccess.middleware');
const { requireActiveSubscription, requireFeature } = require('../../middlewares/subscriptionGuard.middleware');
const { checkAnyPermission } = require('../../middlewares/rbac.middleware');
const { PERMISSIONS } = require('../../utils/constants');
const validate = require('../../middlewares/validate.middleware');
const { createCreditMemoSchema } = require('../../validations/creditMemo.validation');

const CM_STAFF_PERMS = [
  PERMISSIONS.POS_BILLING,
  PERMISSIONS.BILLING_CREATE,
  PERMISSIONS.ORDER_VIEW_STORE,
  PERMISSIONS.ORDER_VIEW_ALL,
  PERMISSIONS.VIEW_FINANCIAL_REPORTS
];

const CM_MANAGER_PERMS = [
  PERMISSIONS.BILLING_CANCEL,
  PERMISSIONS.ORDER_REFUND,
  PERMISSIONS.ACCOUNTING_PERIOD_LOCK
];

router.use(
  authenticate,
  resolveTenantContext,
  resolveBranchContext({ required: false }),
  requireActiveSubscription({ allowReadOnly: true }),
  requireFeature('credit_memos')
);

router.get('/', checkAnyPermission(CM_STAFF_PERMS), creditMemoController.getAllCreditMemos);
router.post('/', checkAnyPermission(CM_STAFF_PERMS), validate(createCreditMemoSchema), creditMemoController.createCreditMemo);
router.get('/search/:term', checkAnyPermission(CM_STAFF_PERMS), creditMemoController.searchActiveMemos);
router.post('/send-combined-otp', checkAnyPermission(CM_STAFF_PERMS), creditMemoController.sendCombinedRedemptionOtp);
router.post('/verify-combined-otp', checkAnyPermission(CM_STAFF_PERMS), creditMemoController.verifyCombinedRedemptionOtp);
router.post('/:memoId/send-otp', checkAnyPermission(CM_STAFF_PERMS), creditMemoController.sendRedemptionOtp);
router.post('/:memoId/verify-otp', checkAnyPermission(CM_STAFF_PERMS), creditMemoController.verifyRedemptionOtp);
router.put('/:id', checkAnyPermission(CM_MANAGER_PERMS), creditMemoController.updateCreditMemo);
router.delete('/:id', checkAnyPermission(CM_MANAGER_PERMS), creditMemoController.deleteCreditMemo);

module.exports = router;
