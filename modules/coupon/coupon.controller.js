const couponService = require('./coupon.service');
const { asyncHandler } = require('../../middlewares/error.middleware');
const ApiResponse = require('../../utils/ApiResponse');
const ApiError = require('../../utils/ApiError');
const prisma = require('../../config/prisma');

const mapCouponData = (data) => {
  const mapped = { ...data };

  if (mapped.expiryDate) {
    mapped.endDate = new Date(mapped.expiryDate);
    delete mapped.expiryDate;
  }

  if (mapped.startDate) {
    mapped.startDate = new Date(mapped.startDate);
  } else if (!data.id) {
    mapped.startDate = new Date();
  }

  if (mapped.minPurchase !== undefined) {
    mapped.minOrderAmount = mapped.minPurchase;
    delete mapped.minPurchase;
  }

  delete mapped.perUserLimit;
  delete mapped.tenantId;

  if (mapped.usageLimit !== undefined) {
    mapped.usageLimit = mapped.usageLimit === '' || mapped.usageLimit === null ? null : parseInt(mapped.usageLimit, 10);
  }
  if (mapped.discountValue !== undefined) mapped.discountValue = Number(mapped.discountValue);
  if (mapped.maxDiscount !== undefined && mapped.maxDiscount !== '') mapped.maxDiscount = Number(mapped.maxDiscount);
  if (mapped.minOrderAmount !== undefined) mapped.minOrderAmount = Number(mapped.minOrderAmount);

  return mapped;
};

const createCoupon = asyncHandler(async (req, res) => {
  const mappedData = mapCouponData(req.body);
  const coupon = await prisma.coupon.create({
    data: { ...mappedData, tenantId: req.tenantId }
  });
  ApiResponse.created(coupon, 'Coupon created successfully').send(res);
});

const validateCoupon = asyncHandler(async (req, res) => {
  const { code, cartTotal } = req.body;
  const coupon = await couponService.validateCoupon(code, req.user.id, cartTotal, req.tenantId);
  const discountAmount = couponService.calculateDiscount(coupon, cartTotal);

  ApiResponse.success({ coupon, discountAmount }, 'Coupon is valid').send(res);
});

const getCoupons = asyncHandler(async (req, res) => {
  const isPrivileged = ['admin', 'super_admin', 'business_owner', 'tenant_admin', 'branch_manager', 'ADMIN'].includes(
    req.tenantMembership?.roleCode || req.user.role
  );

  const query = {
    tenantId: req.tenantId,
    ...(isPrivileged ? {} : { isActive: true, endDate: { gt: new Date() } })
  };

  const { page, limit } = req.query;

  if (page && limit) {
    const pageNum = parseInt(page, 10) || 1;
    const limitNum = parseInt(limit, 10) || 10;
    const skip = (pageNum - 1) * limitNum;

    const [coupons, total] = await Promise.all([
      prisma.coupon.findMany({
        where: query,
        skip,
        take: limitNum,
        orderBy: { createdAt: 'desc' }
      }),
      prisma.coupon.count({ where: query })
    ]);

    return ApiResponse.paginated(coupons, pageNum, limitNum, total, 'Coupons fetched successfully').send(res);
  }

  const coupons = await prisma.coupon.findMany({
    where: query,
    orderBy: { createdAt: 'desc' }
  });
  ApiResponse.success(coupons, 'Coupons fetched successfully').send(res);
});

const updateCoupon = asyncHandler(async (req, res) => {
  const existing = await prisma.coupon.findFirst({
    where: { id: req.params.id, tenantId: req.tenantId }
  });
  if (!existing) throw ApiError.notFound('Coupon not found');

  const mappedData = mapCouponData(req.body);
  const coupon = await prisma.coupon.update({
    where: { id: existing.id },
    data: mappedData
  });
  ApiResponse.success(coupon, 'Coupon updated successfully').send(res);
});

const deleteCoupon = asyncHandler(async (req, res) => {
  const existing = await prisma.coupon.findFirst({
    where: { id: req.params.id, tenantId: req.tenantId }
  });
  if (!existing) throw ApiError.notFound('Coupon not found');

  await prisma.coupon.delete({ where: { id: existing.id } });
  ApiResponse.success(null, 'Coupon deleted successfully').send(res);
});

module.exports = {
  createCoupon,
  validateCoupon,
  getCoupons,
  updateCoupon,
  deleteCoupon
};
