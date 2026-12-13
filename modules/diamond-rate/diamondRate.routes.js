const express = require('express');
const { authenticate } = require('../../middlewares/auth.middleware');
const { resolveTenantContext } = require('../../middlewares/tenantContext.middleware');
const { requireActiveSubscription } = require('../../middlewares/subscriptionGuard.middleware');
const { checkPermission } = require('../../middlewares/rbac.middleware');
const { PERMISSIONS } = require('../../utils/constants');
const diamondRateController = require('./diamondRate.controller');

const router = express.Router();

router.use(authenticate, resolveTenantContext);

router.get('/latest', diamondRateController.getLatestRates);
router.get('/history', checkPermission(PERMISSIONS.SET_GOLD_RATES), diamondRateController.getRateHistory);

router.post('/', requireActiveSubscription(), checkPermission(PERMISSIONS.SET_GOLD_RATES), diamondRateController.addRate);
router.put('/:id', requireActiveSubscription(), checkPermission(PERMISSIONS.SET_GOLD_RATES), diamondRateController.updateRate);
router.delete('/:id', requireActiveSubscription(), checkPermission(PERMISSIONS.SET_GOLD_RATES), diamondRateController.deleteRate);

module.exports = router;
