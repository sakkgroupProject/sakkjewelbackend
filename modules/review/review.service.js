const prisma = require('../../config/prisma');
const ApiError = require('../../utils/ApiError');
const logger = require('../../utils/logger');
const { Filter } = require('bad-words');

const filter = new Filter();

const createReview = async (reviewData) => {
  const { tenantId, user, product, rating, title, comment, images, guestName, guestEmail } = reviewData;

  if ((title && filter.isProfane(title)) || (comment && filter.isProfane(comment))) {
    throw ApiError.badRequest('Review contains inappropriate language.');
  }

  const productDoc = await prisma.product.findFirst({
    where: { id: product, ...(tenantId ? { tenantId } : {}) }
  });
  if (!productDoc) throw ApiError.notFound('Product not found');
  const resolvedTenantId = tenantId || productDoc.tenantId;

  let isVerifiedPurchase = false;

  if (user) {
    const hasPurchased = await prisma.order.findFirst({
      where: {
        tenantId: resolvedTenantId,
        userId: user,
        orderStatus: { in: ['delivered', 'completed'] },
        items: { some: { productId: product } }
      }
    });

    if (hasPurchased) {
      isVerifiedPurchase = true;
    }

    const existingReview = await prisma.review.findFirst({
      where: { tenantId: resolvedTenantId, userId: user, productId: product }
    });

    if (existingReview) {
      const updatedReview = await prisma.review.update({
        where: { id: existingReview.id },
        data: {
          rating: Number(rating),
          title,
          comment,
          images: images || existingReview.images,
          status: 'pending',
          isVerifiedPurchase
        }
      });
      logger.info(`Review updated for product ${product} by user ${user}`);
      return updatedReview;
    }
  }

  const review = await prisma.review.create({
    data: {
      tenantId: resolvedTenantId,
      userId: user || undefined,
      guestName,
      guestEmail,
      productId: product,
      rating: Number(rating),
      title,
      comment,
      images,
      isVerifiedPurchase,
      status: 'pending'
    }
  });

  logger.info(`Review submitted for product ${product} (tenant: ${resolvedTenantId})`);
  return review;
};

const getProductReviews = async (productId, options = {}, tenantId = null) => {
  const { page = 1, limit = 10, rating, withImages } = options;
  const skip = (Number(page) - 1) * Number(limit);

  const where = {
    productId,
    status: 'approved',
    ...(tenantId ? { tenantId } : {})
  };

  if (rating) where.rating = Number(rating);
  if (withImages === 'true') where.images = { not: null };

  const [reviews, total, distributionStats] = await Promise.all([
    prisma.review.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip,
      take: Number(limit),
      include: { user: { select: { name: true } } }
    }),
    prisma.review.count({ where }),
    prisma.review.groupBy({
      by: ['rating'],
      where: { productId, status: 'approved', ...(tenantId ? { tenantId } : {}) },
      _count: { rating: true }
    })
  ]);

  const ratingDistribution = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
  distributionStats.forEach((stat) => {
    if (ratingDistribution[stat.rating] !== undefined) {
      ratingDistribution[stat.rating] = stat._count.rating;
    }
  });

  return { reviews, total, page: Number(page), limit: Number(limit), ratingDistribution };
};

const updateProductRating = async (productId) => {
  const stats = await prisma.review.aggregate({
    where: { productId, status: 'approved' },
    _avg: { rating: true },
    _count: { id: true }
  });

  if (stats._count.id > 0) {
    await prisma.product.update({
      where: { id: productId },
      data: {
        rating: Math.round(stats._avg.rating * 10) / 10,
        numReviews: stats._count.id
      }
    });
  } else {
    await prisma.product.update({
      where: { id: productId },
      data: { rating: 0, numReviews: 0 }
    });
  }
};

const approveReview = async (reviewId, tenantId = null) => {
  const review = await prisma.review.findFirst({
    where: { id: reviewId, ...(tenantId ? { tenantId } : {}) }
  });
  if (!review) throw ApiError.notFound('Review not found');

  const updatedReview = await prisma.review.update({
    where: { id: reviewId },
    data: { status: 'approved' }
  });

  await updateProductRating(review.productId);
  logger.info(`Review ${reviewId} approved`);
  return updatedReview;
};

const rejectReview = async (reviewId, tenantId = null) => {
  const review = await prisma.review.findFirst({
    where: { id: reviewId, ...(tenantId ? { tenantId } : {}) }
  });
  if (!review) throw ApiError.notFound('Review not found');

  return await prisma.review.update({
    where: { id: reviewId },
    data: { status: 'rejected' }
  });
};

const replyToReview = async (reviewId, message, adminId, tenantId = null) => {
  const review = await prisma.review.findFirst({
    where: { id: reviewId, ...(tenantId ? { tenantId } : {}) }
  });
  if (!review) throw ApiError.notFound('Review not found');

  return await prisma.review.update({
    where: { id: reviewId },
    data: {
      reply: {
        message,
        adminId,
        date: new Date().toISOString()
      }
    }
  });
};

const markHelpful = async (reviewId, tenantId = null) => {
  const existing = await prisma.review.findFirst({
    where: { id: reviewId, ...(tenantId ? { tenantId } : {}) }
  });
  if (!existing) throw ApiError.notFound('Review not found');
  return await prisma.review.update({
    where: { id: reviewId },
    data: { helpfulCount: { increment: 1 } }
  });
};

const markNotHelpful = async (reviewId, tenantId = null) => {
  const existing = await prisma.review.findFirst({
    where: { id: reviewId, ...(tenantId ? { tenantId } : {}) }
  });
  if (!existing) throw ApiError.notFound('Review not found');
  return await prisma.review.update({
    where: { id: reviewId },
    data: { notHelpfulCount: { increment: 1 } }
  });
};

const reportReview = async (reviewId, reason, tenantId = null) => {
  const review = await prisma.review.findFirst({
    where: { id: reviewId, ...(tenantId ? { tenantId } : {}) }
  });
  if (!review) throw ApiError.notFound('Review not found');

  const reasons = review.reportReasons && Array.isArray(review.reportReasons) ? [...review.reportReasons] : [];
  if (reason) reasons.push(reason);

  return await prisma.review.update({
    where: { id: reviewId },
    data: { reported: true, reportReasons: reasons }
  });
};

const getAllReviews = async (query = {}, options = {}, tenantId = null) => {
  const page = parseInt(options.page, 10) || 1;
  const limit = parseInt(options.limit, 10) || 20;
  const skip = (page - 1) * limit;

  const where = { ...(tenantId ? { tenantId } : {}) };
  if (query.status) where.status = query.status;
  if (query.product) where.productId = query.product;
  if (query.user) where.userId = query.user;

  const [reviews, total] = await Promise.all([
    prisma.review.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip,
      take: limit,
      include: {
        user: { select: { name: true, email: true } },
        product: { select: { name: true, sku: true } }
      }
    }),
    prisma.review.count({ where })
  ]);

  return { reviews, total, page, limit };
};

const deleteReview = async (reviewId, tenantId = null) => {
  const review = await prisma.review.findFirst({
    where: { id: reviewId, ...(tenantId ? { tenantId } : {}) }
  });
  if (!review) throw ApiError.notFound('Review not found');

  const productId = review.productId;
  await prisma.review.delete({ where: { id: reviewId } });
  await updateProductRating(productId);
  logger.info(`Review ${reviewId} deleted`);
  return true;
};

module.exports = {
  createReview,
  getProductReviews,
  approveReview,
  rejectReview,
  replyToReview,
  markHelpful,
  markNotHelpful,
  reportReview,
  getAllReviews,
  deleteReview
};
