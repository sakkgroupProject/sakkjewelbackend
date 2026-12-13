const express = require('express');
const router = express.Router();
const contactController = require('./contact.controller');
const { authenticate } = require('../../middlewares/auth.middleware');
const { resolveTenantContext } = require('../../middlewares/tenantContext.middleware');
const { checkPermission } = require('../../middlewares/rbac.middleware');
const { PERMISSIONS } = require('../../utils/constants');

router.use(authenticate, resolveTenantContext);

router.post('/', contactController.submitInquiry);
router.get('/', checkPermission(PERMISSIONS.MANAGE_CONTACTS), contactController.getAllInquiries);
router.delete('/:id', checkPermission(PERMISSIONS.MANAGE_CONTACTS), contactController.deleteInquiry);

module.exports = router;
