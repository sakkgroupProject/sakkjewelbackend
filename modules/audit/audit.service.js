const prisma = require('../../config/prisma');

const logStockChange = async (data, tx = null) => {
  const db = tx || prisma;
  if (!data.performedBy && !data.performedById) {
    console.warn('Audit log skipped: No performedBy provided.');
    return null;
  }

  let tenantId = data.tenantId;
  const entityId = data.product || data.productId;
  if (!tenantId && entityId) {
    const prod = await db.product.findUnique({ where: { id: entityId }, select: { tenantId: true } }).catch(() => null);
    tenantId = prod?.tenantId;
  }
  if (!tenantId) return null;

  return await db.audit.create({
    data: {
      tenantId,
      storeId: data.storeId || null,
      entityType: 'Product',
      entityId,
      action: data.action || 'UPDATE_STOCK',
      changes: {
        type: data.type,
        beforeQuantity: data.beforeQuantity,
        afterQuantity: data.afterQuantity,
        quantityChanged: data.quantityChanged,
        costImpact: data.costImpact,
        referenceId: data.referenceId,
        notes: data.notes
      },
      performedById: data.performedBy || data.performedById
    }
  });
};

const getProductAudits = async (productId, tenantId = null) => {
  const rawLogs = await prisma.audit.findMany({
    where: {
      ...(tenantId ? { tenantId } : {}),
      entityType: 'Product',
      entityId: productId
    },
    orderBy: { createdAt: 'desc' },
    include: { performedBy: { select: { name: true, role: true } } }
  });

  return rawLogs.map((log) => {
    const changes = log.changes || {};
    return {
      ...log,
      type: changes.type,
      beforeQuantity: changes.beforeQuantity,
      afterQuantity: changes.afterQuantity,
      quantityChanged: changes.quantityChanged,
      costImpact: changes.costImpact,
      referenceId: changes.referenceId,
      notes: changes.notes
    };
  });
};

const getGlobalAudits = async (filters = {}, options = {}) => {
  const { page = 1, limit = 20 } = options;
  const skip = (Number(page) - 1) * Number(limit);

  const prismaFilters = {
    ...(filters.tenantId ? { tenantId: filters.tenantId } : {}),
    entityType: 'Product'
  };

  if (filters.productId) {
    prismaFilters.entityId = filters.productId;
  }

  if (filters.type) {
    prismaFilters.changes = { path: ['type'], equals: filters.type };
  }

  if (filters.action) {
    prismaFilters.action = { contains: filters.action, mode: 'insensitive' };
  }

  if (filters.startDate || filters.endDate) {
    prismaFilters.createdAt = {};
    if (filters.startDate) prismaFilters.createdAt.gte = new Date(filters.startDate);
    if (filters.endDate) prismaFilters.createdAt.lte = new Date(filters.endDate);
  }

  if (filters.search && filters.search.trim()) {
    const term = filters.search.trim();
    const matchingProducts = await prisma.product.findMany({
      where: {
        ...(filters.tenantId ? { tenantId: filters.tenantId } : {}),
        OR: [
          { name: { contains: term, mode: 'insensitive' } },
          { sku: { contains: term, mode: 'insensitive' } },
          { tagId: { contains: term, mode: 'insensitive' } }
        ]
      },
      select: { id: true }
    });
    const productIds = matchingProducts.map((p) => p.id);

    prismaFilters.OR = [
      ...(productIds.length > 0 ? [{ entityId: { in: productIds } }] : []),
      { action: { contains: term, mode: 'insensitive' } },
      { changes: { path: ['notes'], string_contains: term } },
      { changes: { path: ['referenceId'], string_contains: term } }
    ];
  }

  const [rawLogs, total] = await Promise.all([
    prisma.audit.findMany({
      where: prismaFilters,
      orderBy: { createdAt: 'desc' },
      skip,
      take: Number(limit),
      include: { performedBy: { select: { id: true, name: true, role: true } } }
    }),
    prisma.audit.count({ where: prismaFilters })
  ]);

  const logs = await Promise.all(
    rawLogs.map(async (log) => {
      let product = null;
      if (log.entityType === 'Product') {
        product = await prisma.product.findFirst({
          where: { id: log.entityId, ...(filters.tenantId ? { tenantId: filters.tenantId } : {}) },
          select: { name: true, sku: true, tagId: true }
        });
      }
      const changes = log.changes || {};
      return {
        ...log,
        product,
        type: changes.type,
        beforeQuantity: changes.beforeQuantity,
        afterQuantity: changes.afterQuantity,
        quantityChanged: changes.quantityChanged,
        costImpact: changes.costImpact,
        referenceId: changes.referenceId,
        notes: changes.notes
      };
    })
  );

  return { logs, total, page: Number(page), limit: Number(limit) };
};

module.exports = {
  logStockChange,
  getProductAudits,
  getGlobalAudits
};
