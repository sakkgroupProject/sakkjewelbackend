const express = require('express');
const router = express.Router();
const schemeController = require('./scheme.controller');
const { authenticate } = require('../../middlewares/auth.middleware');
const { resolveTenantContext } = require('../../middlewares/tenantContext.middleware');
const { resolveBranchContext } = require('../../middlewares/branchAccess.middleware');
const { requireActiveSubscription, requireFeature } = require('../../middlewares/subscriptionGuard.middleware');
const { checkPermission, checkAnyPermission } = require('../../middlewares/rbac.middleware');
const { PERMISSIONS } = require('../../utils/constants');

// Public generic scheme rules catalog
router.get('/terms', schemeController.getSchemeTerms);

// All tenant-specific scheme operations require authentication & tenant context
router.use(authenticate, resolveTenantContext, requireActiveSubscription({ allowReadOnly: true }), requireFeature('schemes'));

router.get('/settings', resolveBranchContext({ required: false }), schemeController.getSchemeSettings);
router.put('/settings', resolveBranchContext({ required: false }), checkPermission(PERMISSIONS.SCHEME_SETTINGS), schemeController.updateSchemeSettings);

router.post('/enroll', resolveBranchContext({ required: false }), schemeController.enrollCustomer);
router.get('/', resolveBranchContext({ required: false }), checkPermission(PERMISSIONS.SCHEME_VIEW), schemeController.getStoreSchemes);
router.get('/statements', schemeController.getUserStatements);
router.get('/:id', schemeController.getScheme);
router.get('/:id/passbook-pdf', schemeController.downloadPassbookPdf);
router.get('/:id/quote', schemeController.getRedemptionQuote);
router.post('/:id/request-closure-otp', schemeController.requestClosureOTP);
router.post('/:id/verify-closure-otp', schemeController.verifyClosureOTP);
router.post('/:id/request-management-otp', checkAnyPermission([PERMISSIONS.SCHEME_MANAGE, PERMISSIONS.POS_BILLING, PERMISSIONS.SCHEME_VIEW]), schemeController.requestManagementClosureOTP);
router.post('/:id/verify-management-otp', checkAnyPermission([PERMISSIONS.SCHEME_MANAGE, PERMISSIONS.POS_BILLING, PERMISSIONS.SCHEME_VIEW]), schemeController.verifyManagementClosureOTP);
router.post('/:id/close-with-otp', schemeController.closeSchemeWithOTP);
router.post('/process-expired', checkPermission(PERMISSIONS.SCHEME_MANAGE), schemeController.processExpiredSchemes);
router.put('/:id', checkPermission(PERMISSIONS.SCHEME_MANAGE), schemeController.updateScheme);
router.delete('/:id', checkPermission(PERMISSIONS.SCHEME_MANAGE), schemeController.deleteScheme);
router.post('/:id/create-payment-order', schemeController.createPaymentOrder);
router.post('/:id/verify-payment', schemeController.verifyPayment);
router.post('/:id/installments', resolveBranchContext({ required: false }), schemeController.recordInstallment);

module.exports = router;
