const DEFAULT_BATCH_SIZE = 500;
const DEFAULT_MAX_BATCHES = 50;

/**
 * Iterates over a Prisma model in bounded chunks to prevent OOM on large tenants.
 * Works identically with live Prisma and mockHarness test doubles.
 */
const forEachChunk = async (model, queryArgs = {}, worker) => {
  if (!model || typeof model.findMany !== 'function') return 0;
  const {
    batchSize = DEFAULT_BATCH_SIZE,
    maxBatches = DEFAULT_MAX_BATCHES,
    where,
    include,
    select,
    orderBy
  } = queryArgs;

  let processed = 0;
  let batchIndex = 0;

  while (batchIndex < maxBatches) {
    const batch = await model.findMany({
      ...(where ? { where } : {}),
      ...(include ? { include } : {}),
      ...(select ? { select } : {}),
      ...(orderBy ? { orderBy } : {}),
      take: batchSize,
      skip: batchIndex * batchSize
    });

    if (!Array.isArray(batch) || batch.length === 0) break;
    await worker(batch, batchIndex);
    processed += batch.length;
    if (batch.length < batchSize) break;
    batchIndex += 1;
  }

  return processed;
};

module.exports = {
  DEFAULT_BATCH_SIZE,
  DEFAULT_MAX_BATCHES,
  forEachChunk
};
