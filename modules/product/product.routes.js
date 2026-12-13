const express = require('express');
const router = express.Router();
const productController = require('./product.controller');
const { authenticate } = require('../../middlewares/auth.middleware');
const { resolveTenantContext } = require('../../middlewares/tenantContext.middleware');
const { resolveBranchContext } = require('../../middlewares/branchAccess.middleware');
const { requireActiveSubscription } = require('../../middlewares/subscriptionGuard.middleware');
const { checkPermission } = require('../../middlewares/rbac.middleware');
const { productImageUpload } = require('../../middlewares/upload.middleware');
const validate = require('../../middlewares/validate.middleware');
const productValidation = require('../../validations/product.validation');
const { PERMISSIONS } = require('../../utils/constants');

const parseProductData = (req, res, next) => {
  const fieldsToParse = ['metalDetails', 'stoneDetails', 'basicDetails', 'categoryAttributes', 'specifications'];
  fieldsToParse.forEach((field) => {
    if (req.body[field] && typeof req.body[field] === 'string') {
      try {
        req.body[field] = JSON.parse(req.body[field]);
      } catch (error) {
        console.warn(`Failed to parse ${field}:`, error.message);
      }
    }
  });
  next();
};

// All product operations are strictly tenant-scoped
router.use(authenticate, resolveTenantContext, resolveBranchContext({ required: false }));

router.get('/', productController.getAllProducts);
router.get('/featured', productController.getFeaturedProducts);
router.get('/trending', productController.getTrendingProducts);
router.get('/scan/:code', productController.scanProduct);
router.get('/category/:category', productController.getProductsByCategory);
router.get('/:id', productController.getProduct);

router.post(
  '/',
  requireActiveSubscription(),
  checkPermission(PERMISSIONS.PRODUCT_CREATE),
  productImageUpload,
  parseProductData,
  validate(productValidation.createProduct),
  productController.createProduct
);
router.put(
  '/:id',
  requireActiveSubscription(),
  checkPermission(PERMISSIONS.PRODUCT_EDIT),
  productImageUpload,
  parseProductData,
  validate(productValidation.updateProduct),
  productController.updateProduct
);
router.patch(
  '/:id/stock',
  requireActiveSubscription(),
  checkPermission(PERMISSIONS.PRODUCT_EDIT),
  productController.updateStock
);
router.delete(
  '/:id',
  requireActiveSubscription(),
  checkPermission(PERMISSIONS.PRODUCT_DELETE),
  productController.deleteProduct
);
router.post('/:id/reserve', requireActiveSubscription(), checkPermission(PERMISSIONS.PRODUCT_EDIT), productController.reserveProduct);
router.post('/:id/release-reservation', requireActiveSubscription(), checkPermission(PERMISSIONS.PRODUCT_EDIT), productController.releaseReservation);
router.post('/:id/print-tag', requireActiveSubscription(), checkPermission(PERMISSIONS.PRODUCT_EDIT), productController.printTag);
router.get('/:id/tag-history', productController.getTagHistory);

module.exports = router;
