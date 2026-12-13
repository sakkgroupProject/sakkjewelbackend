const express = require('express');
const router = express.Router();
const {
  getAllCategories,
  getCategory,
  createCategory,
  updateCategory,
  deleteCategory
} = require('./category.controller');
const { authenticate } = require('../../middlewares/auth.middleware');
const { resolveTenantContext } = require('../../middlewares/tenantContext.middleware');
const { requireActiveSubscription } = require('../../middlewares/subscriptionGuard.middleware');
const { checkPermission } = require('../../middlewares/rbac.middleware');
const { PERMISSIONS } = require('../../utils/constants');
const { singleImageUpload } = require('../../middlewares/upload.middleware');

router.use(authenticate, resolveTenantContext);

router.get('/', getAllCategories);
router.get('/:id', getCategory);

router.post('/', requireActiveSubscription(), checkPermission(PERMISSIONS.MANAGE_CATEGORIES), singleImageUpload, createCategory);
router.put('/:id', requireActiveSubscription(), checkPermission(PERMISSIONS.MANAGE_CATEGORIES), singleImageUpload, updateCategory);
router.delete('/:id', requireActiveSubscription(), checkPermission(PERMISSIONS.MANAGE_CATEGORIES), deleteCategory);

module.exports = router;
