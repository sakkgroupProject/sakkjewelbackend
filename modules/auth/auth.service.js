const crypto = require('crypto');
const prisma = require('../../config/prisma');
const ApiError = require('../../utils/ApiError');
const { generateTokens, verifyRefreshToken } = require('../../utils/jwt');
const { cacheHelper } = require('../../config');
const { CACHE_KEYS, CACHE_TTL, SUCCESS_MESSAGES } = require('../../utils/constants');
const logger = require('../../utils/logger');
const otpService = require('../../utils/otpService');
const { comparePassword, hashPassword } = require('../../utils/hash');

/**
 * Helper: Resolve tenant record if tenantCode/slug/id is supplied
 */
const resolveOptionalTenant = async (tenantIdentifier) => {
  if (!tenantIdentifier) return null;
  const val = String(tenantIdentifier).trim();
  return await prisma.tenant.findFirst({
    where: {
      OR: [{ id: val }, { code: val.toUpperCase() }, { slug: val.toLowerCase() }]
    }
  });
};

/**
 * Helper: Load tenant, subscription, membership, and authorized branches for a user
 */
const loadSessionContext = async (user) => {
  if (!user.tenantId) {
    return { tenant: null, subscription: null, membership: null, branches: [] };
  }

  const [tenant, membership] = await Promise.all([
    prisma.tenant.findUnique({
      where: { id: user.tenantId },
      include: {
        settings: true,
        subscription: { include: { plan: true } }
      }
    }),
    user.role !== 'user'
      ? prisma.tenantMembership.findUnique({
          where: { tenantId_userId: { tenantId: user.tenantId, userId: user.id } },
          include: { primaryBranch: { include: { invoiceSettings: true } } }
        })
      : null
  ]);

  if (user.role !== 'user' && (!membership || !membership.isActive || membership.terminatedAt)) {
    throw ApiError.forbidden('Your staff access to this shop has been deactivated or terminated');
  }

  let branches = [];
  if (tenant) {
    const branchWhere = { tenantId: tenant.id, status: { not: 'closed' } };
    if (membership && !membership.canAccessAllBranches) {
      const allowedIds = Array.from(
        new Set([
          ...(membership.authorizedBranchIds || []),
          ...(membership.primaryBranchId ? [membership.primaryBranchId] : [])
        ])
      );
      branchWhere.id = { in: allowedIds };
    }
    branches = await prisma.store.findMany({
      where: branchWhere,
      include: { invoiceSettings: true },
      orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }]
    });
  }

  return {
    tenant,
    subscription: tenant?.subscription || null,
    membership,
    branches
  };
};

/**
 * Send OTP to phone number
 */
const sendOTP = async (phone, purpose = 'login', tenantIdentifier = null) => {
  try {
    const tenant = await resolveOptionalTenant(tenantIdentifier);
    const otp = await otpService.generateAndStoreOTP(phone, undefined, purpose, null, {
      brandName: tenant?.businessName || 'SAKK JEWEL ERP'
    });

    const isSandbox = process.env.IS_SANDBOX === 'true' || process.env.NODE_ENV !== 'production';

    return {
      message: isSandbox ? `[SANDBOX] OTP is: ${otp}` : SUCCESS_MESSAGES.OTP_SENT,
      phone,
      otp: isSandbox ? otp : undefined,
      sandboxOtp: isSandbox ? otp : undefined
    };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    logger.error(`Error sending OTP: ${error.message}`);
    throw ApiError.internal('Failed to send OTP');
  }
};

/**
 * Verify OTP and login/register user (scoped to tenant if provided)
 */
const verifyOTP = async (phone, otp, name = null, email = null, tenantIdentifier = null, meta = {}) => {
  try {
    // Verify without consuming yet so 409 shop selection retries with the same OTP work cleanly
    await otpService.verifyOTP(phone, otp, false);
    const tenant = await resolveOptionalTenant(tenantIdentifier);

    const where = tenant ? { tenantId: tenant.id, phone } : { phone };
    const candidates = await prisma.user.findMany({
      where,
      include: { tenant: { select: { id: true, code: true, slug: true, businessName: true } } }
    });

    if (candidates.length > 1 && !tenant) {
      const err = new ApiError(409, 'Multiple shops are linked to this phone. Please select a shop.');
      err.data = {
        requiresShopSelection: true,
        tenants: candidates.map((m) => ({
          id: m.tenant?.id || m.tenantId,
          code: m.tenant?.code,
          slug: m.tenant?.slug,
          businessName: m.tenant?.businessName
        }))
      };
      throw err;
    }

    await otpService.verifyOTP(phone, otp, true);

    let user = candidates[0] || null;
    let isNewUser = false;
    const now = new Date();

    if (!user) {
      if (!tenant) {
        throw ApiError.badRequest('Shop Code / tenant is required to register a new account');
      }
      user = await prisma.user.create({
        data: {
          tenantId: tenant.id,
          phone,
          name: name || `User${phone.slice(-4)}`,
          email: email || null,
          isPhoneVerified: true,
          lastLogin: now
        }
      });
      isNewUser = true;
    } else {
      if (user.lockUntil && user.lockUntil > now) throw ApiError.forbidden('Account is temporarily locked');
      if (!user.isActive) throw ApiError.forbidden('Account is deactivated');

      user = await prisma.user.update({
        where: { id: user.id },
        data: {
          isPhoneVerified: true,
          lastLogin: now,
          name: name && !user.name ? name : undefined,
          email: email && !user.email ? email : undefined
        }
      });
    }

    const sessionCtx = await loadSessionContext(user);
    let sessionRecord = null;
    if (prisma.userSession) {
      sessionRecord = await prisma.userSession.create({
        data: {
          tenantId: user.tenantId || null,
          userId: user.id,
          deviceInfo: meta?.deviceInfo || 'OTP Client',
          ipAddress: meta?.ipAddress || null,
          expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
        }
      });
    }
    const tokens = generateTokens(user.id, user.role, {
      tenantId: user.tenantId || undefined,
      ...(sessionRecord?.id ? { sessionId: sessionRecord.id } : {})
    });

    user = await prisma.user.update({
      where: { id: user.id },
      data: { refreshToken: tokens.refreshToken }
    });

    const userJson = { ...user };
    delete userJson.password;
    delete userJson.refreshToken;
    delete userJson.tenant;

    await cacheHelper.set(`${CACHE_KEYS.USER}${user.id}`, JSON.stringify(userJson), CACHE_TTL.MEDIUM);
    await cacheHelper.set(`${CACHE_KEYS.REFRESH_TOKEN}${user.id}`, tokens.refreshToken, 7 * 24 * 60 * 60);

    return {
      message: SUCCESS_MESSAGES.LOGIN_SUCCESS,
      user: userJson,
      tokens,
      isNewUser,
      ...sessionCtx
    };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    logger.error(`Error verifying OTP: ${error.message}`);
    throw ApiError.internal('Failed to verify OTP');
  }
};

/**
 * Login user with phone/email, password, and optional tenantCode/slug
 */
const login = async (phoneOrEmail, password, tenantIdentifier = null, meta = {}) => {
  try {
    const identifier = String(phoneOrEmail || '').trim();
    const tenant = await resolveOptionalTenant(tenantIdentifier);

    const where = {
      ...(tenant ? { tenantId: tenant.id } : {}),
      deletedAt: null,
      OR: [{ phone: identifier }, { email: identifier.toLowerCase() }]
    };

    const matches = await prisma.user.findMany({
      where,
      include: { tenant: { select: { id: true, code: true, slug: true, businessName: true } } }
    });

    if (matches.length === 0) {
      throw ApiError.unauthorized('Invalid credentials');
    }

    if (matches.length > 1 && !tenant) {
      const err = new ApiError(
        409,
        'Multiple shops are linked to this phone/email. Please enter your Shop Code.'
      );
      err.data = matches.map((m) => ({
        code: m.tenant?.code,
        slug: m.tenant?.slug,
        businessName: m.tenant?.businessName
      }));
      throw err;
    }

    let user = matches[0];
    if (!user.isActive) {
      throw ApiError.forbidden('Account is deactivated');
    }

    const now = new Date();
    if (user.lockUntil && user.lockUntil > now) {
      throw ApiError.forbidden('Account is temporarily locked');
    }

    if (!user.password) {
      throw ApiError.badRequest('Please use OTP login or set a password first');
    }

    const isMatch = await comparePassword(password, user.password);
    if (!isMatch) {
      if (user.lockUntil && user.lockUntil < now) {
        await prisma.user.update({
          where: { id: user.id },
          data: { loginAttempts: 1, lockUntil: null }
        });
      } else {
        const attempts = user.loginAttempts + 1;
        const lockData = { loginAttempts: attempts };
        if (attempts >= 5) {
          lockData.lockUntil = new Date(Date.now() + 2 * 60 * 60 * 1000);
        }
        await prisma.user.update({
          where: { id: user.id },
          data: lockData
        });
      }
      throw ApiError.unauthorized('Invalid credentials');
    }

    if (user.twoFactorEnabled) {
      const providedCode = meta?.totpCode ? String(meta.totpCode).trim() : '';
      if (!providedCode) {
        return {
          requires2FA: true,
          userId: user.id,
          message: 'Two-factor authentication code required'
        };
      }
      const valid2FA = verify2FACodeInternal(user.twoFactorSecret, providedCode);
      if (!valid2FA) {
        throw ApiError.unauthorized('Invalid two-factor authentication code');
      }
    }

    const sessionCtx = await loadSessionContext(user);
    let sessionRecord = null;
    if (prisma.userSession) {
      sessionRecord = await prisma.userSession.create({
        data: {
          tenantId: user.tenantId || null,
          userId: user.id,
          deviceInfo: meta?.deviceInfo || 'Web/POS Client',
          ipAddress: meta?.ipAddress || null,
          expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
        }
      });
    }
    const tokens = generateTokens(user.id, user.role, {
      tenantId: user.tenantId || undefined,
      ...(sessionRecord?.id ? { sessionId: sessionRecord.id } : {})
    });

    user = await prisma.user.update({
      where: { id: user.id },
      data: {
        loginAttempts: 0,
        lockUntil: null,
        lastLogin: now,
        refreshToken: tokens.refreshToken
      }
    });

    const userJson = { ...user };
    delete userJson.password;
    delete userJson.refreshToken;
    delete userJson.tenant;

    await cacheHelper.set(`${CACHE_KEYS.USER}${user.id}`, JSON.stringify(userJson), CACHE_TTL.MEDIUM);
    await cacheHelper.set(`${CACHE_KEYS.REFRESH_TOKEN}${user.id}`, tokens.refreshToken, 7 * 24 * 60 * 60);

    return {
      message: SUCCESS_MESSAGES.LOGIN_SUCCESS,
      user: userJson,
      tokens,
      ...sessionCtx
    };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    logger.error(`Error during login: ${error.message}`);
    throw ApiError.internal('Login failed');
  }
};

/**
 * Refresh access token
 */
const refreshAccessToken = async (refreshToken) => {
  try {
    if (!refreshToken) {
      throw ApiError.unauthorized('Refresh token required');
    }

    const decoded = verifyRefreshToken(refreshToken);
    const cachedToken = await cacheHelper.get(`${CACHE_KEYS.REFRESH_TOKEN}${decoded.id}`);

    if (!cachedToken || cachedToken !== refreshToken) {
      throw ApiError.unauthorized('Invalid refresh token');
    }

    const user = await prisma.user.findUnique({ where: { id: decoded.id } });
    if (!user) throw ApiError.unauthorized('User not found');
    if (!user.isActive) throw ApiError.forbidden('Account is deactivated');
    if (user.refreshToken !== refreshToken) throw ApiError.unauthorized('Invalid refresh token');

    if (decoded.sessionId && prisma.userSession) {
      const session = await prisma.userSession.findFirst({ where: { id: decoded.sessionId, userId: user.id } });
      if (!session || session.revokedAt) {
        throw ApiError.unauthorized('Session has been revoked. Please login again.');
      }
    }

    const tokens = generateTokens(user.id, user.role, {
      tenantId: user.tenantId || undefined,
      ...(decoded.sessionId ? { sessionId: decoded.sessionId } : {})
    });

    await prisma.user.update({
      where: { id: user.id },
      data: { refreshToken: tokens.refreshToken }
    });

    await cacheHelper.set(`${CACHE_KEYS.REFRESH_TOKEN}${user.id}`, tokens.refreshToken, 7 * 24 * 60 * 60);

    return {
      message: 'Token refreshed successfully',
      tokens
    };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    logger.error(`Error refreshing token: ${error.message}`);
    throw ApiError.unauthorized('Invalid refresh token');
  }
};

const logout = async (userId) => {
  try {
    await prisma.user.update({
      where: { id: userId },
      data: { refreshToken: null }
    });

    await cacheHelper.del(`${CACHE_KEYS.USER}${userId}`);
    await cacheHelper.del(`${CACHE_KEYS.REFRESH_TOKEN}${userId}`);
    await cacheHelper.del(`${CACHE_KEYS.CART}${userId}`);

    return { message: SUCCESS_MESSAGES.LOGOUT_SUCCESS };
  } catch (error) {
    logger.error(`Error during logout: ${error.message}`);
    throw ApiError.internal('Logout failed');
  }
};

const checkPhoneExists = async (phone, tenantIdentifier = null) => {
  const tenant = await resolveOptionalTenant(tenantIdentifier);
  const user = await prisma.user.findFirst({
    where: {
      phone,
      ...(tenant ? { tenantId: tenant.id } : {})
    }
  });

  return {
    exists: !!user,
    isRegistered: !!user
  };
};

/**
 * Verify credentials for POS Override — strictly scoped to req.tenantId!
 */
const verifyPOSOverride = async (phoneOrEmail, password, tenantId) => {
  if (!tenantId) {
    throw ApiError.forbidden('Tenant context is required for POS override');
  }

  const identifier = String(phoneOrEmail || '').trim();
  const user = await prisma.user.findFirst({
    where: {
      tenantId,
      deletedAt: null,
      isActive: true,
      OR: [{ phone: identifier }, { email: identifier.toLowerCase() }]
    }
  });

  if (!user || !user.password) {
    throw ApiError.unauthorized('Invalid manager credentials for this shop');
  }

  const isMatch = await comparePassword(password, user.password);
  if (!isMatch) {
    throw ApiError.unauthorized('Invalid manager credentials for this shop');
  }

  const membership = await prisma.tenantMembership.findUnique({
    where: { tenantId_userId: { tenantId, userId: user.id } },
    include: { tenantRole: true }
  });
  if (!membership || !membership.isActive || membership.terminatedAt) {
    throw ApiError.forbidden('Manager membership is not active in this shop');
  }

  const { ROLE_PERMISSIONS, PERMISSIONS } = require('../../utils/constants');
  const effectiveRole = membership.roleCode || user.role;
  const allowedPermissions = [
    ...(ROLE_PERMISSIONS[effectiveRole] || []),
    ...(ROLE_PERMISSIONS[user.role] || []),
    ...(Array.isArray(membership.tenantRole?.permissions) ? membership.tenantRole.permissions : [])
  ];
  if (!allowedPermissions.includes(PERMISSIONS.POS_OVERRIDE_BILL) && !membership.canApproveManagementOtp) {
    throw ApiError.forbidden('You do not have permission to override POS bills');
  }

  await prisma.audit.create({
    data: {
      tenantId,
      entityType: 'POSOrder',
      entityId: user.id,
      action: 'POS_OVERRIDE_AUTHORIZED',
      changes: { authorizedBy: user.id, role: user.role },
      performedById: user.id
    }
  }).catch(() => {});

  return {
    success: true,
    message: 'Override authorized',
    manager: {
      id: user.id,
      name: user.name,
      role: user.role
    }
  };
};

const forgotPassword = async (phoneOrEmail, tenantIdentifier = null) => {
  const tenant = await resolveOptionalTenant(tenantIdentifier);
  const identifier = String(phoneOrEmail || '').trim();
  const user = await prisma.user.findFirst({
    where: {
      ...(tenant ? { tenantId: tenant.id } : {}),
      OR: [{ phone: identifier }, { email: identifier.toLowerCase() }]
    }
  });

  if (!user) throw ApiError.notFound('No account found with this phone/email');
  if (!user.phone) throw ApiError.badRequest('Phone number not associated with this account.');

  return await sendOTP(user.phone, 'reset_password', user.tenantId);
};

const resetPassword = async (phone, otp, newPassword, tenantIdentifier = null) => {
  await otpService.verifyOTP(phone, otp);
  const tenant = await resolveOptionalTenant(tenantIdentifier);

  const user = await prisma.user.findFirst({
    where: {
      phone,
      ...(tenant ? { tenantId: tenant.id } : {})
    }
  });
  if (!user) throw ApiError.notFound('User not found');

  const hashedPassword = await hashPassword(newPassword);
  await prisma.user.update({
    where: { id: user.id },
    data: { password: hashedPassword }
  });

  return { message: 'Password reset successfully' };
};

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

const encodeBase32 = (buffer) => {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return output;
};

const decodeBase32 = (str) => {
  const clean = String(str || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
};

// RFC 6238 HMAC-SHA1 over Base32 secret with 8-byte big-endian counter (compatible with Google Authenticator / Authy)
const generateTotpCode = (secret, stepOffset = 0) => {
  const step = Math.floor(Date.now() / 30000) + stepOffset;
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeUInt32BE(Math.floor(step / 0x100000000), 0);
  counterBuf.writeUInt32BE(step >>> 0, 4);
  const keyBuf = /^[A-Z2-7]+=*$/i.test(String(secret)) ? decodeBase32(secret) : Buffer.from(String(secret));
  const hmac = crypto.createHmac('sha1', keyBuf).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const codeInt = ((hmac[offset] & 0x7f) << 24) | ((hmac[offset + 1] & 0xff) << 16) | ((hmac[offset + 2] & 0xff) << 8) | (hmac[offset + 3] & 0xff);
  return String(codeInt % 1000000).padStart(6, '0');
};

const verify2FACodeInternal = (secret, code) => {
  if (!secret || !code) return false;
  const clean = String(code).trim();
  return [-1, 0, 1].some((offset) => generateTotpCode(secret, offset) === clean);
};

const enable2FA = async (userId) => {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw ApiError.notFound('User not found');

  const secret = encodeBase32(crypto.randomBytes(20));
  await prisma.user.update({
    where: { id: userId },
    data: { twoFactorEnabled: true, twoFactorSecret: secret }
  });

  const sampleCurrentCode = generateTotpCode(secret, 0);
  return {
    twoFactorEnabled: true,
    secret,
    otpauthUrl: `otpauth://totp/SAKKJewelERP:${encodeURIComponent(user.email || user.phone || user.id)}?secret=${secret}&issuer=SAKK%20JEWEL%20ERP&algorithm=SHA1&digits=6&period=30`,
    currentVerificationCodeForTest: process.env.NODE_ENV === 'production' ? undefined : sampleCurrentCode
  };
};

const verify2FA = async (userId, code) => {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user || !user.twoFactorSecret) throw ApiError.badRequest('2FA is not configured for this account');
  if (!verify2FACodeInternal(user.twoFactorSecret, code)) {
    throw ApiError.unauthorized('Invalid 2FA verification code');
  }
  return { verified: true };
};

const disable2FA = async (userId) => {
  await prisma.user.update({
    where: { id: userId },
    data: { twoFactorEnabled: false, twoFactorSecret: null }
  });
  return { twoFactorEnabled: false };
};

const listActiveSessions = async (userId) => {
  return await prisma.userSession.findMany({
    where: { userId, revokedAt: null },
    orderBy: { createdAt: 'desc' }
  });
};

const revokeSession = async (userId, sessionId) => {
  const session = await prisma.userSession.findFirst({ where: { id: sessionId, userId } });
  if (!session) throw ApiError.notFound('Session not found');
  return await prisma.userSession.update({
    where: { id: session.id },
    data: { revokedAt: new Date() }
  });
};

const revokeAllSessions = async (userId) => {
  const res = await prisma.userSession.updateMany({
    where: { userId, revokedAt: null },
    data: { revokedAt: new Date() }
  });
  await prisma.user.update({ where: { id: userId }, data: { refreshToken: null } });
  await cacheHelper.del(`${CACHE_KEYS.REFRESH_TOKEN}${userId}`);
  await cacheHelper.del(`${CACHE_KEYS.USER}${userId}`);
  return { revokedCount: res.count || 0 };
};

module.exports = {
  sendOTP,
  verifyOTP,
  login,
  refreshAccessToken,
  logout,
  checkPhoneExists,
  verifyPOSOverride,
  forgotPassword,
  resetPassword,
  loadSessionContext,
  enable2FA,
  verify2FA,
  disable2FA,
  listActiveSessions,
  revokeSession,
  revokeAllSessions
};
