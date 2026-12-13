const prisma = require('../config/prisma');
const ApiError = require('../utils/ApiError');
const { SUBSCRIPTION_STATUS } = require('../utils/constants');

/**
 * Enforces subscription lifecycle status and read-only retention mode.
 */
const requireActiveSubscription = ({ allowReadOnly = true } = {}) => {
  return (req, res, next) => {
    try {
      const sub = req.subscription;
      const tenant = req.tenant;

      if (!sub || !tenant) {
        throw ApiError.forbidden('No active SAKK JEWEL ERP subscription found for this shop');
      }

      const now = new Date();
      let effectiveStatus = sub.status;

      if (effectiveStatus === SUBSCRIPTION_STATUS.TRIAL && sub.trialEndsAt && now > new Date(sub.trialEndsAt)) {
        effectiveStatus = SUBSCRIPTION_STATUS.EXPIRED;
      } else if (
        (effectiveStatus === SUBSCRIPTION_STATUS.PAST_DUE || effectiveStatus === SUBSCRIPTION_STATUS.GRACE_PERIOD) &&
        sub.graceEndsAt &&
        now > new Date(sub.graceEndsAt)
      ) {
        effectiveStatus = SUBSCRIPTION_STATUS.SUSPENDED;
      }

      const isReadMethod = req.method === 'GET' || req.method === 'HEAD';
      const restrictedStatuses = [
        SUBSCRIPTION_STATUS.SUSPENDED,
        SUBSCRIPTION_STATUS.CANCELLED,
        SUBSCRIPTION_STATUS.EXPIRED
      ];

      if (restrictedStatuses.includes(effectiveStatus) || tenant.status === 'suspended' || tenant.status === 'read_only') {
        if (allowReadOnly && isReadMethod) {
          res.setHeader('X-Subscription-Status', effectiveStatus);
          return next();
        }
        return next(
          new ApiError(
            402,
            `Subscription is ${effectiveStatus}. Please renew or upgrade your SAKK JEWEL ERP plan to perform this operation.`
          )
        );
      }

      if (effectiveStatus === SUBSCRIPTION_STATUS.PAST_DUE || effectiveStatus === SUBSCRIPTION_STATUS.GRACE_PERIOD) {
        res.setHeader('X-Subscription-Warning', `Subscription is in ${effectiveStatus} period. Please settle invoice.`);
      }

      next();
    } catch (error) {
      next(error);
    }
  };
};

/**
 * Verifies the tenant's subscription plan (or addOns) includes a given feature module.
 */
const requireFeature = (featureCode) => {
  return (req, res, next) => {
    try {
      const sub = req.subscription;
      if (!sub || !sub.plan) {
        return next(new ApiError(402, 'Active subscription plan required'));
      }

      const planFeatures = Array.isArray(sub.plan.features) ? sub.plan.features : [];
      const addOns = Array.isArray(sub.addOnModules) ? sub.addOnModules : [];

      if (!planFeatures.includes(featureCode) && !addOns.includes(featureCode)) {
        return next(
          ApiError.forbidden(
            `Feature "${featureCode}" is not included in your current "${sub.plan.name}" plan. Please upgrade to unlock it.`
          )
        );
      }

      next();
    } catch (error) {
      next(error);
    }
  };
};

/**
 * Enforces plan branch limits before creating a new branch.
 */
const checkBranchQuota = async (req, res, next) => {
  try {
    const sub = req.subscription;
    const tenantId = req.tenantId;
    if (!sub || !sub.plan) {
      throw new ApiError(402, 'Active subscription required to create branches');
    }

    const maxAllowed = sub.plan.maxBranches === -1
      ? Infinity
      : Number(sub.plan.maxBranches || 1) + Number(sub.extraBranches || 0);

    const activeCount = await prisma.store.count({
      where: { tenantId, status: { not: 'closed' } }
    });

    if (activeCount >= maxAllowed) {
      throw ApiError.forbidden(
        `Branch limit reached (${activeCount}/${maxAllowed}) for your ${sub.plan.name} plan. Upgrade your plan or purchase an extra branch add-on.`
      );
    }

    next();
  } catch (error) {
    next(error);
  }
};

/**
 * Enforces plan user/staff limits before inviting/creating a new employee.
 */
const checkUserQuota = async (req, res, next) => {
  try {
    const sub = req.subscription;
    const tenantId = req.tenantId;
    if (!sub || !sub.plan) {
      throw new ApiError(402, 'Active subscription required to add staff');
    }

    const maxAllowed = sub.plan.maxUsers === -1
      ? Infinity
      : Number(sub.plan.maxUsers || 5) + Number(sub.extraUsers || 0);

    const activeStaffCount = await prisma.tenantMembership.count({
      where: { tenantId, isActive: true, terminatedAt: null }
    });

    if (activeStaffCount >= maxAllowed) {
      throw ApiError.forbidden(
        `Staff account limit reached (${activeStaffCount}/${maxAllowed}) for your ${sub.plan.name} plan. Upgrade your plan to add more staff.`
      );
    }

    next();
  } catch (error) {
    next(error);
  }
};

module.exports = {
  requireActiveSubscription,
  requireFeature,
  checkBranchQuota,
  checkUserQuota
};
