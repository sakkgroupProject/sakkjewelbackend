const authService = require('./auth.service');
const ApiResponse = require('../../utils/ApiResponse');
const { asyncHandler } = require('../../middlewares/error.middleware');

/**
 * Send OTP to phone
 * @route POST /api/v1/auth/send-otp
 * @access Public
 */
const sendOTP = asyncHandler(async (req, res) => {
  const { phone, tenantCode, tenantSlug } = req.body;

  const result = await authService.sendOTP(phone, 'login', tenantCode || tenantSlug);

  ApiResponse.success(result, result.message).send(res);
});

/**
 * Login with email/phone and password
 * @route POST /api/v1/auth/login
 * @access Public
 */
const login = asyncHandler(async (req, res) => {
  const { phone, email, password, tenantCode, tenantSlug, totpCode } = req.body;
  const identifier = phone || email;

  const result = await authService.login(identifier, password, tenantCode || tenantSlug, {
    totpCode,
    deviceInfo: req.headers['user-agent'] || 'Web Client',
    ipAddress: req.ip || null
  });

  ApiResponse.success(result, result.message).send(res);
});

/**
 * Verify OTP and login/register
 * @route POST /api/v1/auth/verify-otp
 * @access Public
 */
const verifyOTP = asyncHandler(async (req, res) => {
  const { phone, otp, name, email, tenantCode, tenantSlug, shopSlug, tenantId } = req.body;

  const result = await authService.verifyOTP(
    phone,
    otp,
    name,
    email,
    tenantCode || tenantSlug || shopSlug || tenantId,
    { deviceInfo: req.headers['user-agent'] || 'Mobile/Web Client', ipAddress: req.ip || null }
  );

  ApiResponse.success(result, result.message).send(res);
});

/**
 * Refresh access token
 * @route POST /api/v1/auth/refresh-token
 * @access Public
 */
const refreshToken = asyncHandler(async (req, res) => {
  const { refreshToken } = req.body;

  const result = await authService.refreshAccessToken(refreshToken);

  ApiResponse.success(result, result.message).send(res);
});

/**
 * Logout user
 * @route POST /api/v1/auth/logout
 * @access Private
 */
const logout = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const { refreshToken } = req.body;

  const result = await authService.logout(userId, refreshToken);

  ApiResponse.success(result, result.message).send(res);
});

/**
 * Check if phone exists
 * @route POST /api/v1/auth/check-phone
 * @access Public
 */
const checkPhone = asyncHandler(async (req, res) => {
  const { phone } = req.body;

  const result = await authService.checkPhoneExists(phone);

  ApiResponse.success(result, 'Phone check completed').send(res);
});

/**
 * Get current user
 * @route GET /api/v1/auth/me
 * @access Private
 */
const getCurrentUser = asyncHandler(async (req, res) => {
  const sessionCtx = await authService.loadSessionContext(req.user);
  ApiResponse.success(
    {
      ...req.user,
      tenant: sessionCtx.tenant,
      subscription: sessionCtx.subscription,
      membership: sessionCtx.membership,
      branches: sessionCtx.branches
    },
    'User fetched successfully'
  ).send(res);
});

/**
 * Verify credentials for POS Override (Strictly tenant-scoped)
 * @route POST /api/v1/auth/verify-pos-override
 * @access Private (Authenticated tenant staff)
 */
const verifyPOSOverride = asyncHandler(async (req, res) => {
  const { phone, email, password } = req.body;
  const result = await authService.verifyPOSOverride(phone || email, password, req.tenantId);
  ApiResponse.success(result, result.message).send(res);
});

/**
 * Forgot password (send OTP)
 * @route POST /api/v1/auth/forgot-password
 * @access Public
 */
const forgotPassword = asyncHandler(async (req, res) => {
  const { phone, email, tenantCode, tenantSlug } = req.body;
  const result = await authService.forgotPassword(phone || email, tenantCode || tenantSlug);
  ApiResponse.success(result, 'OTP sent to your registered phone number').send(res);
});

/**
 * Reset password
 * @route POST /api/v1/auth/reset-password
 * @access Public
 */
const resetPassword = asyncHandler(async (req, res) => {
  const { phone, otp, newPassword, tenantCode, tenantSlug } = req.body;
  const result = await authService.resetPassword(phone, otp, newPassword, tenantCode || tenantSlug);
  ApiResponse.success(result, result.message).send(res);
});

const enable2FA = asyncHandler(async (req, res) => {
  const result = await authService.enable2FA(req.user.id);
  ApiResponse.success(result, 'Two-Factor Authentication enabled').send(res);
});

const verify2FA = asyncHandler(async (req, res) => {
  const result = await authService.verify2FA(req.user.id, req.body?.code);
  ApiResponse.success(result, '2FA code verified').send(res);
});

const disable2FA = asyncHandler(async (req, res) => {
  const result = await authService.disable2FA(req.user.id);
  ApiResponse.success(result, 'Two-Factor Authentication disabled').send(res);
});

const listSessions = asyncHandler(async (req, res) => {
  const sessions = await authService.listActiveSessions(req.user.id);
  ApiResponse.success(sessions, 'Active device sessions fetched').send(res);
});

const revokeSession = asyncHandler(async (req, res) => {
  const result = await authService.revokeSession(req.user.id, req.params.id);
  ApiResponse.success(result, 'Session revoked').send(res);
});

const revokeAllSessions = asyncHandler(async (req, res) => {
  const result = await authService.revokeAllSessions(req.user.id);
  ApiResponse.success(result, 'All active device sessions revoked').send(res);
});

module.exports = {
  sendOTP,
  verifyOTP,
  login,
  refreshToken,
  logout,
  checkPhone,
  getCurrentUser,
  verifyPOSOverride,
  forgotPassword,
  resetPassword,
  enable2FA,
  verify2FA,
  disable2FA,
  listSessions,
  revokeSession,
  revokeAllSessions
};

