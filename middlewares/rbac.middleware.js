const ApiError = require('../utils/ApiError');
const { ROLE_PERMISSIONS } = require('../utils/constants');

const resolveEffectivePermissions = (req) => {
  const effectiveRole = req.membership?.roleCode || req.user?.role;
  const rolePerms = ROLE_PERMISSIONS[effectiveRole] || ROLE_PERMISSIONS[req.user?.role] || [];
  const customPerms = Array.isArray(req.membership?.tenantRole?.permissions)
    ? req.membership.tenantRole.permissions
    : [];
  return Array.from(new Set([...rolePerms, ...customPerms]));
};

const checkPermission = (permission) => {
  return (req, res, next) => {
    try {
      if (!req.user) {
        throw ApiError.unauthorized('Authentication required');
      }

      const allowedPermissions = resolveEffectivePermissions(req);
      if (!allowedPermissions.includes(permission)) {
        throw ApiError.forbidden(`Permission denied: ${permission} required`);
      }

      next();
    } catch (error) {
      next(error);
    }
  };
};

const checkAnyPermission = (permissions) => {
  return (req, res, next) => {
    try {
      if (!req.user) {
        throw ApiError.unauthorized('Authentication required');
      }

      const allowedPermissions = resolveEffectivePermissions(req);
      const hasPermission = permissions.some((p) => allowedPermissions.includes(p));

      if (!hasPermission) {
        throw ApiError.forbidden('Permission denied: Insufficient permissions');
      }

      next();
    } catch (error) {
      next(error);
    }
  };
};

module.exports = {
  checkPermission,
  checkAnyPermission,
  resolveEffectivePermissions
};
