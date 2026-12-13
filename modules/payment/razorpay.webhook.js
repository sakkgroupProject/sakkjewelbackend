const { verifyWebhookSignature } = require('../../config/razorpay');
const { withPlatformContext } = require('../../config/tenantPrisma');
const logger = require('../../utils/logger');

const handleWebhook = async (req, res) => {
  try {
    const signature = req.headers['x-razorpay-signature'];
    const rawBody = req.rawBody
      ? req.rawBody.toString('utf8')
      : Buffer.isBuffer(req.body)
        ? req.body.toString('utf8')
        : typeof req.body === 'string'
          ? req.body
          : JSON.stringify(req.body);

    const isValid = verifyWebhookSignature(rawBody, signature, process.env.RAZORPAY_WEBHOOK_SECRET);
    if (!isValid) {
      return res.status(400).json({ error: 'Invalid signature' });
    }

    const parsedBody =
      Buffer.isBuffer(req.body) || typeof req.body === 'string'
        ? JSON.parse(rawBody)
        : req.body;
    const event = parsedBody?.event;
    const payload = parsedBody?.payload?.payment?.entity;
    if (!payload) {
      return res.json({ status: 'ok' });
    }

    switch (event) {
      case 'payment.captured':
        await handlePaymentCaptured(payload);
        break;
      case 'payment.failed':
        await handlePaymentFailed(payload);
        break;
      default:
        logger.info(`Unhandled webhook event: ${event}`);
    }

    res.json({ status: 'ok' });
  } catch (error) {
    logger.error(`Webhook error: ${error.message}`);
    res.status(500).json({ error: 'Webhook processing failed' });
  }
};

const handlePaymentCaptured = async (payload) => {
  await withPlatformContext(async (tx) => {
    const order = await tx.order.findUnique({ where: { razorpayOrderId: payload.order_id } });
    if (!order) return;

    if (order.paymentStatus === 'completed' || order.paymentStatus === 'COMPLETED') {
      logger.info(`Order ${order.id} is already marked as completed. Ignoring webhook.`);
      return;
    }

    if (order.orderStatus === 'cancelled' || order.orderStatus === 'CANCELLED') {
      logger.error(`Payment captured for CANCELLED order: ${order.id}. Manual refund may be required.`);
      await tx.order.update({
        where: { id: order.id },
        data: { paymentStatus: 'completed', razorpayPaymentId: payload.id || order.razorpayPaymentId }
      });
      return;
    }

    const updatedOrder = await tx.order.update({
      where: { id: order.id },
      data: {
        paymentStatus: 'completed',
        orderStatus: 'processing',
        razorpayPaymentId: payload.id || order.razorpayPaymentId
      }
    });
    const { postOnlineOrderSaleAccounting } = require('../accounting/accounting.service');
    await postOnlineOrderSaleAccounting({ tx, order: updatedOrder, performedById: order.userId });
    logger.info(`Payment captured for order: ${order.id}`);
  });
};

const handlePaymentFailed = async (payload) => {
  await withPlatformContext(async (tx) => {
    const order = await tx.order.findUnique({ where: { razorpayOrderId: payload.order_id } });
    if (!order) return;

    if (order.paymentStatus === 'completed' || order.paymentStatus === 'COMPLETED') {
      logger.warn(`Payment failed webhook received for already COMPLETED order: ${order.id}. Ignoring.`);
      return;
    }

    await tx.order.update({
      where: { id: order.id },
      data: { paymentStatus: 'failed' }
    });
    logger.info(`Payment failed for order: ${order.id}`);
  });
};

module.exports = { handleWebhook };
