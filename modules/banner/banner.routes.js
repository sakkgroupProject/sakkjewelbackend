const express = require('express');
const router = express.Router();
const bannerController = require('./banner.controller');
const { authenticate } = require('../../middlewares/auth.middleware');
const { resolveTenantContext } = require('../../middlewares/tenantContext.middleware');
const { checkPermission } = require('../../middlewares/rbac.middleware');
const { singleImageUpload } = require('../../middlewares/upload.middleware');
const { PERMISSIONS } = require('../../utils/constants');

router.use(authenticate, resolveTenantContext);

router.get('/', bannerController.getAllBanners);
router.get('/active', bannerController.getActiveBanners);
router.post('/', checkPermission(PERMISSIONS.MANAGE_BANNERS), singleImageUpload, bannerController.createBanner);
router.put('/:id', checkPermission(PERMISSIONS.MANAGE_BANNERS), singleImageUpload, bannerController.updateBanner);
router.delete('/:id', checkPermission(PERMISSIONS.MANAGE_BANNERS), bannerController.deleteBanner);

module.exports = router;
