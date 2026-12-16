const prisma = require('../../config/prisma');
const ApiError = require('../../utils/ApiError');

const validateCoupon = async (code, userId, cartTotal, tenantId = null) => {
  if (!tenantId) {
    throw ApiError.badRequest('Tenant context is required to validate coupon');
  }
  const coupon = await prisma.coupon.findUnique({ where: { tenantId_code: { tenantId, code } } });

  if (!coupon || !coupon.isActive) {
    throw ApiError.notFound('Invalid or inactive coupon code');
  }

  if (coupon.endDate < new Date()) {
    throw ApiError.badRequest('Coupon has expired');
  }

  if (coupon.usageLimit && coupon.usageCount >= coupon.usageLimit) {
    throw ApiError.badRequest('Coupon usage limit reached');
  }

  if (Number(cartTotal) < Number(coupon.minOrderAmount)) {
    throw ApiError.badRequest(`Minimum purchase of ₹${coupon.minOrderAmount} required for this coupon`);
  }

  return coupon;
};

const calculateDiscount = (coupon, cartTotal) => {
  let discount = 0;
  const discountValue = Number(coupon.discountValue);

  if (coupon.discountType === 'percentage') {
    discount = (cartTotal * discountValue) / 100;
    if (coupon.maxDiscount && discount > Number(coupon.maxDiscount)) {
      discount = Number(coupon.maxDiscount);
    }
  } else {
    discount = discountValue;
  }
  return Math.min(discount, cartTotal);
};

module.exports = {
  validateCoupon,
  calculateDiscount
};
