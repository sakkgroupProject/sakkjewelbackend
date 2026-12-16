const express = require('express');
const router = express.Router();
const userController = require('./user.controller');
const authValidation = require('../auth/auth.validation');
const validate = require('../../middlewares/validate.middleware');
const erpVal = require('../../validations/erp.validation');
const { authenticate } = require('../../middlewares/auth.middleware');
const { resolveTenantContext } = require('../../middlewares/tenantContext.middleware');
const { resolveBranchContext } = require('../../middlewares/branchAccess.middleware');
const { checkPermission, checkAnyPermission, resolveEffectivePermissions } = require('../../middlewares/rbac.middleware');
const { PERMISSIONS } = require('../../utils/constants');
const { profileImageUpload } = require('../../middlewares/upload.middleware');

router.use(authenticate, resolveTenantContext);

// Profile routes
router.get('/profile', userController.getProfile);
router.get('/phone', checkAnyPermission([PERMISSIONS.CUSTOMER_VIEW, PERMISSIONS.POS_BILLING]), userController.getUserByPhone);
router.get('/search', checkAnyPermission([PERMISSIONS.CUSTOMER_VIEW, PERMISSIONS.POS_BILLING]), userController.searchCustomers);
router.post('/quick-customer', checkAnyPermission([PERMISSIONS.CUSTOMER_VIEW, PERMISSIONS.POS_BILLING]), resolveBranchContext({ required: false }), validate(erpVal.createQuickCustomer), userController.createQuickCustomer);
router.put('/profile', userController.updateProfile);
router.post('/profile/image', profileImageUpload, userController.uploadProfileImage);

// Address routes
router.get('/addresses', userController.getAddresses);
router.post('/addresses', userController.addAddress);
router.put('/addresses/:addressId', userController.updateAddress);
router.delete('/addresses/:addressId', userController.deleteAddress);

// Cart routes
router.get('/cart', userController.getCart);
router.post('/cart', userController.addToCart);
router.put('/cart/:productId', userController.updateCartItem);
router.delete('/cart/:productId', userController.removeFromCart);
router.delete('/cart', userController.clearCart);

// Wishlist routes
router.get('/wishlist', userController.getWishlist);
router.post('/wishlist', userController.addToWishlist);
router.delete('/wishlist/:productId', userController.removeFromWishlist);
router.delete('/wishlist', userController.clearWishlist);

router.delete('/profile', validate(authValidation.deleteAccount), userController.deleteAccount);

// Loyalty routes
router.get('/loyalty', userController.getLoyaltyInfo);
router.post('/loyalty/redeem', userController.redeemLoyaltyPoints);
router.post('/loyalty/referral', userController.applyReferral);
router.post('/fcm-token', userController.updateFcmToken);

// Customer CRM: Appointments, Complaints, CLV Segments & Upcoming Birthdays/Anniversaries
router.get('/crm/appointments', checkPermission(PERMISSIONS.CUSTOMER_VIEW), resolveBranchContext({ required: false }), userController.listAppointments);
router.post('/crm/appointments', checkPermission(PERMISSIONS.CUSTOMER_VIEW), resolveBranchContext({ required: false }), validate(erpVal.createAppointment), userController.createAppointment);
router.patch('/crm/appointments/:id', checkPermission(PERMISSIONS.CUSTOMER_VIEW), userController.updateAppointment);
router.delete('/crm/appointments/:id', checkPermission(PERMISSIONS.CUSTOMER_VIEW), userController.deleteAppointment);
router.get('/crm/complaints', checkPermission(PERMISSIONS.CUSTOMER_VIEW), userController.listComplaints);
router.post('/crm/complaints', (req, res, next) => {
  if (req.user?.role !== 'user' || resolveEffectivePermissions(req).includes(PERMISSIONS.CUSTOMER_VIEW)) return next();
  if (req.body?.customerId && req.body.customerId !== req.user.id) {
    return res.status(403).json({ success: false, message: 'Customers may only submit complaints for their own account' });
  }
  req.body = { ...(req.body || {}), customerId: req.user.id };
  return next();
}, userController.createComplaint);
router.patch('/crm/complaints/:id', checkPermission(PERMISSIONS.CUSTOMER_VIEW), userController.resolveComplaint);
router.get('/crm/analytics', checkPermission(PERMISSIONS.CUSTOMER_VIEW), userController.getCrmAnalytics);

module.exports = router;