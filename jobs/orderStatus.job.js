const Queue = require('bull');
const logger = require('../utils/logger');
const prisma = require('../config/prisma');
const { sendEmail } = require('./email.job');

const processOrderStatusUpdate = async ({ orderId, status }) => {
  logger.info(`Processing order status update: ${orderId} -> ${status}`);

  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      user: { select: { name: true, email: true, phone: true } },
      store: { select: { name: true } }
    }
  });

  if (order?.user?.email) {
    const orderRef = order.orderNumber || order.id;
    const storeName = order.store?.name || 'SAKK JEWEL ERP Showroom';
    await sendEmail({
      to: order.user.email,
      subject: `Order ${orderRef} Status Update: ${String(status || order.orderStatus).toUpperCase()}`,
      html: `<p>Dear ${order.user.name || 'Customer'},</p><p>Your jewellery order <strong>${orderRef}</strong> at <strong>${storeName}</strong> is now <strong>${String(status || order.orderStatus).toUpperCase()}</strong>.</p><p>Thank you for choosing us.</p>`,
      emailType: 'customer'
    });
  }

  return { processed: true, orderId, status };
};

let orderStatusQueue = null;
if (process.env.NODE_ENV !== 'test' && process.env.DISABLE_QUEUES !== 'true') {
  orderStatusQueue = new Queue('order-status-queue', {
    redis: {
      host: process.env.REDIS_HOST || 'localhost',
      port: Number(process.env.REDIS_PORT || 6379),
      password: process.env.REDIS_PASSWORD || undefined,
      maxRetriesPerRequest: 3
    }
  });

  orderStatusQueue.on('error', (err) => {
    logger.warn(`Bull order-status queue notice: ${err.message}`);
  });

  orderStatusQueue.process(async (job) => {
    return await processOrderStatusUpdate(job.data);
  });
}

const notifyOrderStatus = async (orderId, status) => {
  if (orderStatusQueue) {
    try {
      await orderStatusQueue.add({ orderId, status }, { removeOnComplete: true });
      return;
    } catch (err) {
      logger.warn(`Order status queue add failed (${err.message}), processing inline`);
    }
  }
  await processOrderStatusUpdate({ orderId, status });
};

module.exports = { orderStatusQueue, notifyOrderStatus };
