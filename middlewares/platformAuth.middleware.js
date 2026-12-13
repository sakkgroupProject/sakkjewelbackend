const prisma = require('../config/prisma');
const ApiError = require('../utils/ApiError');
const { verifyAccessToken, extractTokenFromHeader } = require('../utils/jwt');
const { PLATFORM_ROLES } = require('../utils/constants');

/**
 * Authenticates SAKK JEWEL ERP Platform Operators (Super Admin, Support, Billing, Finance).
 */
const authenticatePlatform = async (req, res, next) => {
  try {
    const token = extractTokenFromHeader(req.headers.authorization);
    if (!token) {
      throw ApiError.unauthorized('Platform access token required');
    }

    const decoded = verifyAccessToken(token);
    if (decoded.scope !== 'platform') {
      throw ApiError.forbidden('Platform operator token required');
    }

    const platformUser = await prisma.platformUser.findUnique({
      where: { id: decoded.id },
      select: { id: true, name: true, email: true, phone: true, role: true, isActive: true }
    });

    if (!platformUser || !platformUser.isActive) {
      throw ApiError.forbidden('Platform account not found or deactivated');
    }

    req.platformUser = platformUser;
    next();
  } catch (error) {
    next(error);
  }
};

const requirePlatformRole = (...roles) => (req, res, next) => {
  if (!req.platformUser) {
    return next(ApiError.unauthorized('Platform authentication required'));
  }
  const allowed = roles.length > 0 ? roles : Object.values(PLATFORM_ROLES);
  if (!allowed.includes(req.platformUser.role)) {
    return next(ApiError.forbidden('Insufficient platform permissions'));
  }
  next();
};

module.exports = {
  authenticatePlatform,
  requirePlatformRole
};
