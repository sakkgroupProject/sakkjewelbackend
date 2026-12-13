const express = require('express');
const router = express.Router();
const orderController = require('./order.controller');
const { authenticate } = require('../../middlewares/auth.middleware');
const { resolveTenantContext } = require('../../middlewares/tenantContext.middleware');
const { resolveBranchContext } = require('../../middlewares/branchAccess.middleware');
const { orderLimiter } = require('../../middlewares/rateLimiter.middleware');

router.use(authenticate, resolveTenantContext, resolveBranchContext());

router.post('/', orderLimiter, orderController.createOrder);
router.post('/verify-price', orderController.verifyPrice);
router.post('/bulk-invoice', orderController.downloadBulkInvoices);
router.get('/', orderController.getUserOrders);
router.get('/:id', orderController.getOrder);
router.patch('/:id/cancel', orderController.cancelOrder);
router.post('/:id/return', orderController.returnOrder);
router.delete('/:id/fail', orderController.deleteOrder);

module.exports = router;
