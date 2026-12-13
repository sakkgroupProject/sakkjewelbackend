const userService = require('./user.service');
const loyaltyService = require('./loyalty.service');
const crmService = require('./crm.service');
const ApiResponse = require('../../utils/ApiResponse');
const ApiError = require('../../utils/ApiError');
const { asyncHandler } = require('../../middlewares/error.middleware');
const { deleteFile } = require('../../middlewares/upload.middleware');
const otpService = require('../../utils/otpService');
const { cacheHelper } = require('../../config');
const { CACHE_KEYS } = require('../../utils/constants');

const getProfile = asyncHandler(async (req, res) => {
  const user = await userService.getUser(req.user.id);
  ApiResponse.success(user, 'Profile fetched successfully').send(res);
});

const getUserByPhone = asyncHandler(async (req, res) => {
  const phone = req.query.phone;
  if (!phone) throw ApiError.badRequest('Phone number is required');
  const user = await userService.getUserByPhone(phone, req.tenantId);
  ApiResponse.success(user, 'User fetched successfully').send(res);
});

const searchCustomers = asyncHandler(async (req, res) => {
  const query = req.query.query || req.query.q || req.query.search || req.query.phone;
  const limit = parseInt(req.query.limit, 10) || 10;
  const customers = await userService.searchCustomers(query, limit, req.tenantId);
  ApiResponse.success(customers, 'Customers found').send(res);
});

const createQuickCustomer = asyncHandler(async (req, res) => {
  const user = await userService.createQuickCustomer(req.body, req.tenantId, req.branchId || null);
  ApiResponse.created(user, 'Quick customer created successfully').send(res);
});

const updateProfile = asyncHandler(async (req, res) => {
  const user = await userService.updateProfile(req.user.id, req.body);
  ApiResponse.success(user, 'Profile updated successfully').send(res);
});

const uploadProfileImage = asyncHandler(async (req, res) => {
  if (!req.file) {
    throw ApiError.badRequest('Please upload an image');
  }

  const user = await userService.uploadProfileImage(req.user.id, req.file.path);
  await deleteFile(req.file.path);

  ApiResponse.success(user, 'Profile image uploaded successfully').send(res);
});

const addAddress = asyncHandler(async (req, res) => {
  const user = await userService.addAddress(req.user.id, req.body);
  ApiResponse.created(user, 'Address added successfully').send(res);
});
const getAddresses = asyncHandler(async (req, res) => {
  const addresses = await userService.getAddresses(req.user.id);
  ApiResponse.success(addresses, 'Addresses fetched successfully').send(res);
});

const updateAddress = asyncHandler(async (req, res) => {
  const { addressId } = req.params;
  const user = await userService.updateAddress(req.user.id, addressId, req.body);
  ApiResponse.success(user, 'Address updated successfully').send(res);
});

const deleteAddress = asyncHandler(async (req, res) => {
  const { addressId } = req.params;
  const user = await userService.deleteAddress(req.user.id, addressId);
  ApiResponse.success(user, 'Address deleted successfully').send(res);
});

const getCart = asyncHandler(async (req, res) => {
  const cart = await userService.getCart(req.user.id);
  ApiResponse.success(cart, 'Cart fetched successfully').send(res);
});

const addToCart = asyncHandler(async (req, res) => {
  const { productId, quantity } = req.body;
  const cart = await userService.addToCart(req.user.id, productId, quantity || 1);
  ApiResponse.success(cart, 'Item added to cart').send(res);
});

const updateCartItem = asyncHandler(async (req, res) => {
  const { productId } = req.params;
  const { quantity } = req.body;
  const cart = await userService.updateCartItem(req.user.id, productId, quantity);
  ApiResponse.success(cart, 'Cart updated').send(res);
});

const removeFromCart = asyncHandler(async (req, res) => {
  const { productId } = req.params;
  const cart = await userService.removeFromCart(req.user.id, productId);
  ApiResponse.success(cart, 'Item removed from cart').send(res);
});

const clearCart = asyncHandler(async (req, res) => {
  const cart = await userService.clearCart(req.user.id);
  ApiResponse.success(cart, 'Cart cleared').send(res);
});

const getWishlist = asyncHandler(async (req, res) => {
  const wishlist = await userService.getWishlist(req.user.id);
  ApiResponse.success(wishlist, 'Wishlist fetched successfully').send(res);
});

const addToWishlist = asyncHandler(async (req, res) => {
  const { productId } = req.body;
  const wishlist = await userService.addToWishlist(req.user.id, productId);
  ApiResponse.success(wishlist, 'Added to wishlist').send(res);
});

const removeFromWishlist = asyncHandler(async (req, res) => {
  const { productId } = req.params;
  const wishlist = await userService.removeFromWishlist(req.user.id, productId);
  ApiResponse.success(wishlist, 'Removed from wishlist').send(res);
});
const clearWishlist = asyncHandler(async (req, res) => {
  const wishlist = await userService.clearWishlist(req.user.id);
  ApiResponse.success(wishlist, 'Wishlist cleared successfully').send(res);
});

const requestAccountDeletion = asyncHandler(async (req, res) => {
  const user = req.user;
  const otp = await otpService.generateAndStoreOTP(user.phone);

  const isSandbox = process.env.IS_SANDBOX === 'true' || process.env.NODE_ENV !== 'production';

  ApiResponse.success({
    message: isSandbox ? `[SANDBOX] OTP is: ${otp} (or enter 123456)` : 'OTP sent to your registered phone number',
    otp: isSandbox ? otp : undefined,
    sandboxOtp: isSandbox ? otp : undefined
  }, 'OTP Sent').send(res);
});

const deleteAccount = asyncHandler(async (req, res) => {
  const { phone, otp } = req.body;
  
  await otpService.verifyOTP(phone, otp);

  await userService.deleteAccount(req.user.id);

  ApiResponse.success(null, 'Account deleted successfully').send(res);
});

const getLoyaltyInfo = asyncHandler(async (req, res) => {
  const user = await userService.getLoyaltyInfo(req.user.id);
  const referral = await loyaltyService.getOrCreateReferralCode(req.user.id, req.tenantId);
  ApiResponse.success({ ...user, ...referral }, 'Loyalty info fetched successfully').send(res);
});

const applyReferral = asyncHandler(async (req, res) => {
  const targetCustomerId = (req.user.role !== 'user' && req.body?.customerId) ? req.body.customerId : req.user.id;
  const result = await loyaltyService.applyReferralCode(
    req.tenantId,
    targetCustomerId,
    req.body?.referralCode,
    req.body?.bonusPoints
  );
  ApiResponse.success(result, `Referral applied! Awarded ${result.bonusPointsEach} points to both referrer and customer.`).send(res);
});

const redeemLoyaltyPoints = asyncHandler(async (req, res) => {
  const { points } = req.body;
  if (!points || points <= 0) {
    throw ApiError.badRequest('Points to redeem are required');
  }
  const discountAmount = await loyaltyService.redeemPoints(req.user.id, points);
  ApiResponse.success({ discountAmount }, `Redeemed ${points} points for ₹${discountAmount} discount`).send(res);
});

const updateFcmToken = asyncHandler(async (req, res) => {
  await userService.updateFcmToken(req.user.id, req.body.fcmToken);
  ApiResponse.success(null, 'FCM token updated successfully').send(res);
});

const createAppointment = asyncHandler(async (req, res) => {
  const appt = await crmService.createAppointment(req.tenantId, req.branchId || req.body.storeId || null, req.body);
  ApiResponse.created(appt, 'Customer appointment scheduled').send(res);
});

const listAppointments = asyncHandler(async (req, res) => {
  const appts = await crmService.listAppointments(req.tenantId, req.branchId || req.query.storeId || null);
  ApiResponse.success(appts, 'Appointments fetched').send(res);
});

const updateAppointment = asyncHandler(async (req, res) => {
  const appt = await crmService.updateAppointment(req.tenantId, req.params.id, req.body || {});
  ApiResponse.success(appt, 'Appointment updated').send(res);
});

const deleteAppointment = asyncHandler(async (req, res) => {
  const result = await crmService.deleteAppointment(req.tenantId, req.params.id);
  ApiResponse.success(result, 'Appointment deleted').send(res);
});

const listComplaints = asyncHandler(async (req, res) => {
  const complaints = await crmService.listComplaints(req.tenantId, {
    status: req.query.status,
    customerId: req.query.customerId
  });
  ApiResponse.success(complaints, 'Customer complaints fetched').send(res);
});

const createComplaint = asyncHandler(async (req, res) => {
  const cmp = await crmService.createComplaint(req.tenantId, req.body);
  ApiResponse.created(cmp, 'Customer complaint ticket logged').send(res);
});

const resolveComplaint = asyncHandler(async (req, res) => {
  const cmp = await crmService.resolveComplaint(req.tenantId, req.params.id, req.body || {});
  ApiResponse.success(cmp, 'Complaint ticket updated').send(res);
});

const getCrmAnalytics = asyncHandler(async (req, res) => {
  const windowDays = parseInt(req.query.windowDays, 10) || 30;
  const analytics = await crmService.getCrmAnalyticsAndOccasions(req.tenantId, windowDays);
  ApiResponse.success(analytics, 'CRM analytics & occasions fetched').send(res);
});

module.exports = {
  getProfile,
  getUserByPhone,
  searchCustomers,
  createQuickCustomer,
  updateProfile,
  uploadProfileImage,
  addAddress,
  updateAddress,
  deleteAddress,
  getCart,
  addToCart,
  getAddresses,
  updateCartItem,
  removeFromCart,
  clearCart,
  getWishlist,
  addToWishlist,
  removeFromWishlist,
  clearWishlist,
  requestAccountDeletion,
  deleteAccount,
  getLoyaltyInfo,
  redeemLoyaltyPoints,
  applyReferral,
  updateFcmToken,
  createAppointment,
  listAppointments,
  updateAppointment,
  deleteAppointment,
  createComplaint,
  listComplaints,
  resolveComplaint,
  getCrmAnalytics
};
