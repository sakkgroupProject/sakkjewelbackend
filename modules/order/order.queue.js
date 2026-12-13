const logger = require('../../utils/logger');
const { notifyOrderStatus } = require('../../jobs/orderStatus.job');

let orderQueue = null;

if (process.env.NODE_ENV !== 'test' && process.env.DISABLE_QUEUES !== 'true') {
  try {
    const Queue = require('bull');
    orderQueue = new Queue('order-processing', {
      redis: {
        host: process.env.REDIS_HOST || 'localhost',
        port: Number(process.env.REDIS_PORT || 6379)
      }
    });

    orderQueue.process(async (job) => {
      const { orderId, tenantId, status = 'processing' } = job.data || {};
      logger.info(`Processing queued order: ${orderId} (tenant: ${tenantId || 'n/a'})`);
      if (orderId) {
        await notifyOrderStatus(orderId, status);
      }
      return { processed: true, orderId };
    });

    orderQueue.on('completed', (job) => {
      logger.info(`Order job ${job.id} completed`);
    });

    orderQueue.on('failed', (job, err) => {
      logger.error(`Order job ${job?.id} failed: ${err.message}`);
    });

    orderQueue.on('error', (err) => {
      logger.warn(`Order queue Redis error: ${err.message}`);
    });
  } catch (err) {
    logger.warn(`Order queue fallback to inline processing: ${err.message}`);
    orderQueue = null;
  }
}

const enqueueOrderProcessing = async ({ orderId, tenantId, status = 'pending' }) => {
  if (!orderId) return { queued: false };
  if (orderQueue) {
    try {
      const job = await orderQueue.add(
        { orderId, tenantId, status },
        { attempts: 3, backoff: { type: 'exponential', delay: 2000 }, removeOnComplete: true }
      );
      return { queued: true, jobId: job?.id || null };
    } catch (err) {
      logger.warn(`Order queue enqueue failed for ${orderId}, running inline notification: ${err.message}`);
    }
  }
  await notifyOrderStatus(orderId, status);
  return { queued: false, inlineProcessed: true };
};

module.exports = {
  orderQueue,
  enqueueOrderProcessing
};
