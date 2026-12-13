const express = require('express');
const router = express.Router();
const goldRateController = require('./gold-rate.controller');
const { authenticate } = require('../../middlewares/auth.middleware');
const { resolveTenantContext } = require('../../middlewares/tenantContext.middleware');
const { requireActiveSubscription } = require('../../middlewares/subscriptionGuard.middleware');
const { checkPermission } = require('../../middlewares/rbac.middleware');
const { PERMISSIONS } = require('../../utils/constants');

router.use(authenticate, resolveTenantContext);

router.get('/current', goldRateController.getCurrentRates);
router.get('/latest', goldRateController.getLatestRate);
router.get('/history', goldRateController.getRateHistory);

router.post('/', requireActiveSubscription(), checkPermission(PERMISSIONS.SET_GOLD_RATES), goldRateController.updateRate);
router.delete('/:metal/:purity', requireActiveSubscription(), checkPermission(PERMISSIONS.SET_GOLD_RATES), goldRateController.deleteRate);

// Scheme Replica Routes
router.get('/scheme-current', goldRateController.getSchemeCurrentRates);
router.post('/scheme', requireActiveSubscription(), checkPermission(PERMISSIONS.SET_GOLD_RATES), goldRateController.updateSchemeRate);
router.delete('/scheme/:metal/:purity', requireActiveSubscription(), checkPermission(PERMISSIONS.SET_GOLD_RATES), goldRateController.deleteSchemeRate);

module.exports = router;
