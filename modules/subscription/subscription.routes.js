const express = require('express');
const router = express.Router();
const subscriptionController = require('./subscription.controller');
const { authenticate } = require('../../middlewares/auth.middleware');
const { resolveTenantContext } = require('../../middlewares/tenantContext.middleware');
const { checkPermission } = require('../../middlewares/rbac.middleware');
const { PERMISSIONS } = require('../../utils/constants');

// Public plan catalog & payment webhook
router.get('/plans', subscriptionController.getPlans);
router.post('/webhook', express.raw({ type: 'application/json' }), subscriptionController.webhook);

// Authenticated tenant subscription endpoints
router.use(authenticate, resolveTenantContext);

router.get('/current', subscriptionController.getCurrent);
router.post(
  '/checkout',
  checkPermission(PERMISSIONS.CONFIGURE_GLOBAL_SETTINGS),
  subscriptionController.createCheckout
);
router.post(
  '/verify',
  checkPermission(PERMISSIONS.CONFIGURE_GLOBAL_SETTINGS),
  subscriptionController.verifyPayment
);
router.post(
  '/cancel',
  checkPermission(PERMISSIONS.CONFIGURE_GLOBAL_SETTINGS),
  subscriptionController.cancel
);

module.exports = router;
