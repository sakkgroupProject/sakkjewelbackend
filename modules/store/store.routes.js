const express = require('express');
const router = express.Router();
const storeController = require('./store.controller');
const { authenticate } = require('../../middlewares/auth.middleware');
const { resolveTenantContext } = require('../../middlewares/tenantContext.middleware');
const { requireActiveSubscription, checkBranchQuota } = require('../../middlewares/subscriptionGuard.middleware');
const { checkPermission } = require('../../middlewares/rbac.middleware');
const { PERMISSIONS } = require('../../utils/constants');

// All store/branch operations are strictly tenant-scoped
router.use(authenticate, resolveTenantContext);

router.get('/', storeController.getAllStores);
router.get('/:shopId', storeController.getStoreByShopId);

router.post(
  '/',
  requireActiveSubscription(),
  checkPermission(PERMISSIONS.MANAGE_STORES),
  checkBranchQuota,
  storeController.createStore
);
router.put(
  '/:id',
  requireActiveSubscription(),
  checkPermission(PERMISSIONS.MANAGE_STORES),
  storeController.updateStore
);
router.delete(
  '/:id',
  requireActiveSubscription(),
  checkPermission(PERMISSIONS.MANAGE_STORES),
  storeController.deleteStore
);

module.exports = router;
