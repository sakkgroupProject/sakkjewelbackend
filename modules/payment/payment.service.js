const { sendEmail } = require('../../jobs/email.job');
const { generateOrderConfirmationEmail } = require('../../utils/emailTemplates');
const { createRazorpayOrder, refundPayment } = require('../../config/razorpay');
const prisma = require('../../config/prisma');
const ApiError = require('../../utils/ApiError');
const crypto = require('crypto');
const loyaltyService = require('../user/loyalty.service');
const inventoryService = require('../product/inventory.service');
const logger = require('../../utils/logger');

const createPaymentOrder = async (orderId, tenantId = null, ownerUserId = null) => {
  const order = await prisma.order.findFirst({
    where: { id: orderId, ...(tenantId ? { tenantId } : {}) }
  });
  if (!order) throw ApiError.notFound('Order not found');
  if (ownerUserId && order.userId !== ownerUserId) {
    throw ApiError.forbidden('You can only initiate payment for your own order');
  }

  const razorpayOrder = await createRazorpayOrder(
    Number(order.grandTotal),
    'INR',
    `order_${orderId}`,
    { orderId: orderId.toString(), tenantId: order.tenantId }
  );

  await prisma.order.update({
    where: { id: orderId },
    data: { razorpayOrderId: razorpayOrder.id }
  });

  return {
    orderId: order.id,
    razorpayOrderId: razorpayOrder.id,
    amount: razorpayOrder.amount,
    currency: razorpayOrder.currency,
    keyId: process.env.RAZORPAY_KEY_ID
  };
};

const verifyPayment = async (paymentData, tenantId = null) => {
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = paymentData;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;
  if (!keySecret || !razorpay_signature) {
    throw ApiError.badRequest('Payment signature verification unavailable');
  }

  const text = `${razorpay_order_id}|${razorpay_payment_id}`;
  const expectedSignature = crypto
    .createHmac('sha256', keySecret)
    .update(text)
    .digest('hex');

  const a = Buffer.from(String(expectedSignature));
  const b = Buffer.from(String(razorpay_signature));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw ApiError.badRequest('Invalid payment signature');
  }

  const order = await prisma.order.findFirst({
    where: { razorpayOrderId: razorpay_order_id, ...(tenantId ? { tenantId } : {}) }
  });
  if (!order) throw ApiError.notFound('Order not found');

  if (order.paymentStatus === 'completed') {
    return order;
  }

  const updatedOrder = await prisma.$transaction(async (tx) => {
    const upd = await tx.order.update({
      where: { id: order.id },
      data: {
        razorpayPaymentId: razorpay_payment_id,
        paymentStatus: 'completed',
        orderStatus: 'processing'
      }
    });
    const { postOnlineOrderSaleAccounting } = require('../accounting/accounting.service');
    await postOnlineOrderSaleAccounting({ tx, order: upd, performedById: order.userId });
    return upd;
  });

  logger.info(`Payment verified for order: ${order.id}`);

  if (loyaltyService.awardPointsPrisma) {
    await loyaltyService.awardPointsPrisma(order.userId, Number(order.grandTotal));
  }

  try {
    const fullOrderForEmail = await prisma.order.findUnique({
      where: { id: order.id },
      include: {
        shippingAddress: true,
        items: {
          include: {
            product: {
              include: { metalDetails: true, stoneDetails: true, images: true }
            }
          }
        }
      }
    });
    const user = await prisma.user.findUnique({ where: { id: order.userId } });

    if (user && user.email) {
      const emailContent = generateOrderConfirmationEmail(fullOrderForEmail, user, order.businessSnapshot);
      sendEmail({
        to: user.email,
        emailType: 'customer',
        subject: emailContent.subject,
        text: emailContent.text,
        html: emailContent.html
      }).catch((e) => logger.error(`Order Confirmation Email error: ${e.message}`));
    }
  } catch (err) {
    logger.error(`Failed to send order confirmation email: ${err.message}`);
  }

  return updatedOrder;
};

const handleRefund = async (orderId, tenantId = null) => {
  const order = await prisma.order.findFirst({
    where: { id: orderId, ...(tenantId ? { tenantId } : {}) }
  });
  if (!order) throw ApiError.notFound('Order not found');

  if (!order.razorpayPaymentId) {
    throw ApiError.badRequest('No payment found for this order');
  }

  const refund = await refundPayment(order.razorpayPaymentId);

  const updatedOrder = await prisma.order.update({
    where: { id: orderId },
    data: {
      paymentStatus: 'refunded',
      orderStatus: 'cancelled'
    }
  });

  logger.info(`Refund processed for order: ${orderId}`);
  return { order: updatedOrder, refund };
};

const markPaymentFailed = async (orderId, tenantId = null, ownerUserId = null) => {
  return await prisma.$transaction(async (tx) => {
    const order = await tx.order.findFirst({
      where: { id: orderId, ...(tenantId ? { tenantId } : {}) },
      include: { items: true }
    });

    if (!order) throw ApiError.notFound('Order not found');
    if (ownerUserId && order.userId !== ownerUserId) {
      throw ApiError.forbidden('You can only update payment status on your own order');
    }
    if (order.paymentStatus === 'completed') {
      throw ApiError.badRequest('Completed order cannot be marked failed');
    }

    const updatedOrder = await tx.order.update({
      where: { id: orderId },
      data: {
        paymentStatus: 'failed',
        orderStatus: 'cancelled'
      }
    });

    logger.info(`Payment failed for order: ${orderId}`);

    for (const item of order.items) {
      await inventoryService.updateStock(item.productId, item.quantity, {
        type: 'adjustment',
        action: 'PAYMENT_FAILURE_RESTORE',
        referenceId: order.id,
        performedBy: order.userId,
        tenantId: order.tenantId,
        storeId: order.storeId,
        notes: 'Payment failed, restoring stock',
        tx
      });
    }

    return updatedOrder;
  });
};

module.exports = {
  createPaymentOrder,
  verifyPayment,
  handleRefund,
  markPaymentFailed
};
