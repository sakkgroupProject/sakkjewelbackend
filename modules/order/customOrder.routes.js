const express = require('express');
const customOrderController = require('./customOrder.controller');
const { authenticate } = require('../../middlewares/auth.middleware');
const { resolveTenantContext } = require('../../middlewares/tenantContext.middleware');
const { resolveBranchContext } = require('../../middlewares/branchAccess.middleware');
const { checkPermission } = require('../../middlewares/rbac.middleware');
const { requireActiveSubscription } = require('../../middlewares/subscriptionGuard.middleware');
const { PERMISSIONS } = require('../../utils/constants');
const { singleImageUpload } = require('../../middlewares/upload.middleware');

const router = express.Router();

router.use(authenticate, resolveTenantContext, resolveBranchContext(), requireActiveSubscription({ allowReadOnly: true }));

router.post('/', singleImageUpload, customOrderController.createCustomOrder);
router.get('/my-orders', customOrderController.getMyCustomOrders);
router.put('/:id', singleImageUpload, customOrderController.updateCustomOrder);
router.get('/:id', customOrderController.getCustomOrderById);
router.delete('/:id', customOrderController.deleteCustomOrder);

router.use(checkPermission(PERMISSIONS.ORDER_VIEW_ALL));
router.get('/', customOrderController.getAllCustomOrders);
router.put('/:id/status', customOrderController.updateCustomOrderStatus);

module.exports = router;
