const Queue = require('bull');
const prisma = require('../config/prisma');
const { getRedisClient } = require('../config/redis');
const { CACHE_KEYS } = require('../utils/constants');
const logger = require('../utils/logger');

const queuesEnabled = process.env.NODE_ENV !== 'test' && process.env.DISABLE_QUEUES !== 'true';
const productViewQueue = queuesEnabled
    ? new Queue('product-view-queue', {
        redis: {
            host: process.env.REDIS_HOST || '127.0.0.1',
            port: parseInt(process.env.REDIS_PORT, 10) || 6379,
            password: process.env.REDIS_PASSWORD || undefined
        }
    })
    : null;

if (productViewQueue) {
    productViewQueue.on('error', (err) => {
        logger.warn(`Product view queue error: ${err.message}`);
    });
}

const scanKeys = async (redis, pattern) => {
    const keys = [];
    let cursor = '0';
    do {
        const res = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 200);
        cursor = Array.isArray(res) ? res[0] : '0';
        const batch = Array.isArray(res) && Array.isArray(res[1]) ? res[1] : [];
        keys.push(...batch);
    } while (cursor !== '0');
    return keys;
};

/**
 * Flush Redis view counts to Database
 */
if (productViewQueue) {
    productViewQueue.process('flush-views', async () => {
        const redis = getRedisClient();
        if (!redis) return;
        const pattern = `${CACHE_KEYS.PRODUCT_VIEWS}*`;
        const keys = await scanKeys(redis, pattern);

        if (keys.length === 0) return;

        logger.info(`Flushing ${keys.length} product view counters to DB...`);

        const updates = [];

        for (const key of keys) {
            const productId = key.split(':').filter(Boolean).pop();
            const rawVal = await redis.getdel ? await redis.getdel(key) : await redis.get(key);
            const views = parseInt(rawVal, 10) || 0;
            if (!redis.getdel && views > 0) await redis.set(key, 0);

            if (productId && views > 0) {
                updates.push({ productId, views });
            }
        }

        if (updates.length > 0) {
            try {
                await prisma.$transaction(
                    updates.map(update => prisma.product.update({
                        where: { id: update.productId },
                        data: { views: { increment: update.views } }
                    }))
                );
                logger.info(`Successfully flushed ${updates.length} view updates to DB.`);
            } catch (error) {
                logger.error(`Failed to flush product views: ${error.message}`);
            }
        }
    });
}

/**
 * Schedule the job to run every 5 minutes
 */
const startViewFlushingJob = async () => {
    if (!productViewQueue) return;
    const repeatableJobs = await productViewQueue.getRepeatableJobs();
    for (const job of repeatableJobs) {
        if (job.name === 'flush-views') {
            await productViewQueue.removeRepeatableByKey(job.key);
        }
    }

    await productViewQueue.add('flush-views', {}, {
        jobId: 'flush-views',
        repeat: { cron: '*/5 * * * *' }
    });
};

module.exports = { startViewFlushingJob };
