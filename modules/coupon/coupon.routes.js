const express = require('express');
const router = express.Router();
const couponController = require('./coupon.controller');
const { authenticate } = require('../../middlewares/auth.middleware');
const { resolveTenantContext } = require('../../middlewares/tenantContext.middleware');
const { checkPermission } = require('../../middlewares/rbac.middleware');
const { PERMISSIONS } = require('../../utils/constants');

router.use(authenticate, resolveTenantContext);

router.post('/validate', couponController.validateCoupon);
router.get('/', couponController.getCoupons);

router.post('/', checkPermission(PERMISSIONS.MANAGE_COUPONS), couponController.createCoupon);
router.put('/:id', checkPermission(PERMISSIONS.MANAGE_COUPONS), couponController.updateCoupon);
router.delete('/:id', checkPermission(PERMISSIONS.MANAGE_COUPONS), couponController.deleteCoupon);

module.exports = router;
