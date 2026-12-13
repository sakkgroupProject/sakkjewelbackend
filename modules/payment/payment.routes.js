const express = require('express');
const router = express.Router();
const paymentController = require('./payment.controller');
const { authenticate } = require('../../middlewares/auth.middleware');
const { resolveTenantContext } = require('../../middlewares/tenantContext.middleware');
const { resolveBranchContext } = require('../../middlewares/branchAccess.middleware');
const { checkPermission } = require('../../middlewares/rbac.middleware');
const { PERMISSIONS } = require('../../utils/constants');
const { paymentLimiter } = require('../../middlewares/rateLimiter.middleware');

router.use(authenticate, resolveTenantContext, resolveBranchContext());

router.post('/create-order', paymentLimiter, paymentController.createPaymentOrder);
router.post('/verify', paymentController.verifyPayment);
router.post('/retry/:orderId', paymentLimiter, paymentController.retryPayment);
router.post('/refund/:orderId', checkPermission(PERMISSIONS.ORDER_REFUND), paymentController.refundPayment);
router.get('/my-payments', paymentController.getMyPayments);
router.get('/admin/export', checkPermission(PERMISSIONS.ORDER_VIEW_ALL), paymentController.exportPayments);
router.get('/admin/payments', checkPermission(PERMISSIONS.ORDER_VIEW_ALL), paymentController.getAllPayments);
router.get('/admin/payments/:orderId', checkPermission(PERMISSIONS.ORDER_VIEW_ALL), paymentController.getPaymentByOrderId);
router.put('/:orderId/fail', paymentController.markPaymentFailed);
router.get('/:orderId/receipt', paymentController.downloadPaymentReceipt);

module.exports = router;
