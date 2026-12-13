const crypto = require('crypto');
const prisma = require('../../config/prisma');
const ApiError = require('../../utils/ApiError');
const { nextBranchDocumentNumber } = require('../../utils/businessSnapshot');
const inventoryService = require('../product/inventory.service');

/**
 * Start a physical branch stock verification session capturing current system qty & net weights
 */
const startStockAudit = async (tenantId, storeId, userId, notes = '') => {
  if (!storeId) throw ApiError.badRequest('Branch / Store ID is required to start a physical stock audit');

  const store = await prisma.store.findFirst({ where: { id: storeId, tenantId } });
  if (!store) throw ApiError.forbidden('Branch not found in your shop');

  const auditNumber = await nextBranchDocumentNumber({
    tenantId,
    storeId: store.id,
    docType: 'STOCK_AUDIT',
    prefix: `${store.shop_id}-AUD`,
    padLength: 4
  });

  const balances = await prisma.inventoryBalance.findMany({
    where: { tenantId, storeId: store.id, quantity: { gt: 0 } }
  });

  const balanceMap = new Map(balances.map((b) => [b.productId, Number(b.quantity)]));
  const branchProducts = await prisma.product.findMany({
    where: {
      tenantId,
      deletedAt: null,
      status: { in: ['active', 'qc_pending'] },
      OR: [{ shopId: store.shop_id }, { id: { in: Array.from(balanceMap.keys()) } }]
    },
    include: { metalDetails: true }
  });

  const itemsData = branchProducts
    .map((p) => {
      const expectedQty = balanceMap.has(p.id) ? balanceMap.get(p.id) : Number(p.stock || 0);
      if (expectedQty <= 0) return null;
      const unitWt = Number(p.metalDetails?.netWeight || 0);
      return {
        productId: p.id,
        sku: p.sku,
        huid: p.huid || null,
        expectedQty,
        countedQty: expectedQty,
        varianceQty: 0,
        expectedWeight: Number((unitWt * expectedQty).toFixed(3)),
        countedWeight: Number((unitWt * expectedQty).toFixed(3)),
        varianceWeight: 0,
        resolution: 'pending'
      };
    })
    .filter(Boolean);

  return await prisma.stockAudit.create({
    data: {
      tenantId,
      storeId: store.id,
      auditNumber,
      status: 'in_progress',
      notes,
      startedById: userId,
      items: { create: itemsData }
    },
    include: { items: true }
  });
};

/**
 * Submit physical shelf counts/weights and compute shortages/excesses
 */
const submitStockAuditCounts = async (tenantId, auditId, counts = []) => {
  return await prisma.$transaction(async (tx) => {
    const audit = await tx.stockAudit.findFirst({
      where: { id: auditId, tenantId },
      include: { items: true }
    });
    if (!audit) throw ApiError.notFound('Stock audit session not found');
    if (audit.status === 'reconciled') throw ApiError.badRequest('Audit session is already reconciled');

    for (const c of counts) {
      const item = audit.items.find(
        (it) => it.id === c.auditItemId || it.productId === c.productId || (c.huid && it.huid === c.huid)
      );
      if (!item) continue;

      const countedQty = Number(c.countedQty ?? item.countedQty);
      const countedWeight = Number(c.countedWeight ?? item.countedWeight);
      const varianceQty = countedQty - Number(item.expectedQty);
      const varianceWeight = Number((countedWeight - Number(item.expectedWeight)).toFixed(3));

      await tx.stockAuditItem.update({
        where: { id: item.id },
        data: {
          countedQty,
          countedWeight,
          varianceQty,
          varianceWeight,
          resolution: varianceQty === 0 && varianceWeight === 0 ? 'matched' : 'pending',
          notes: c.notes || item.notes || null
        }
      });
    }

    return await tx.stockAudit.update({
      where: { id: audit.id },
      data: { status: 'submitted' },
      include: { items: true }
    });
  });
};

/**
 * Approve reconciliation & apply shortage/excess adjustments with audit log
 */
const approveStockAudit = async (tenantId, auditId, { resolutions = [], defaultAction = 'adjusted' }, approverId) => {
  return await prisma.$transaction(async (tx) => {
    const audit = await tx.stockAudit.findFirst({
      where: { id: auditId, tenantId },
      include: { items: true }
    });
    if (!audit) throw ApiError.notFound('Stock audit session not found');
    if (audit.status === 'reconciled') throw ApiError.badRequest('Stock audit is already reconciled');

    for (const item of audit.items) {
      const override = resolutions.find((r) => r.auditItemId === item.id || r.productId === item.productId);
      const varianceQty = Number(item.varianceQty || 0);

      if (varianceQty === 0) {
        await tx.stockAuditItem.update({ where: { id: item.id }, data: { resolution: 'matched' } });
        continue;
      }

      const resolution = override?.resolution || defaultAction;
      if (!['adjusted', 'marked_lost', 'marked_damaged'].includes(resolution)) {
        throw ApiError.badRequest(`Invalid resolution "${resolution}"`);
      }

      await inventoryService.updateStock(item.productId, varianceQty, {
        type: 'adjustment',
        action: `AUDIT_${resolution.toUpperCase()}`,
        referenceId: audit.id,
        referenceType: 'StockAudit',
        performedBy: approverId,
        tenantId,
        storeId: audit.storeId,
        notes: `Physical Stock Audit ${audit.auditNumber} (${resolution}): ${override?.notes || ''}`,
        tx
      });

      if (resolution === 'marked_lost' || resolution === 'marked_damaged') {
        await tx.product.update({
          where: { id: item.productId },
          data: { status: resolution === 'marked_lost' ? 'lost' : 'damaged' }
        });
      }

      await tx.stockAuditItem.update({
        where: { id: item.id },
        data: { resolution, notes: override?.notes || item.notes }
      });
    }

    return await tx.stockAudit.update({
      where: { id: audit.id },
      data: {
        status: 'reconciled',
        approvedById: approverId,
        reconciledAt: new Date()
      },
      include: { items: true }
    });
  });
};

const listStockAudits = async (tenantId, storeId = null) => {
  return await prisma.stockAudit.findMany({
    where: { tenantId, ...(storeId ? { storeId } : {}) },
    include: { items: true },
    orderBy: { createdAt: 'desc' }
  });
};

const getStockAuditById = async (tenantId, auditId) => {
  const audit = await prisma.stockAudit.findFirst({
    where: { id: auditId, tenantId },
    include: { items: true }
  });
  if (!audit) throw ApiError.notFound('Stock audit session not found');
  return audit;
};

const cancelStockAudit = async (tenantId, auditId) => {
  const audit = await prisma.stockAudit.findFirst({ where: { id: auditId, tenantId } });
  if (!audit) throw ApiError.notFound('Stock audit session not found');
  if (audit.status === 'reconciled') {
    throw ApiError.badRequest('Reconciled stock audit cannot be cancelled or deleted');
  }
  await prisma.stockAudit.delete({ where: { id: audit.id } });
  return { deleted: true, id: audit.id };
};

module.exports = {
  startStockAudit,
  submitStockAuditCounts,
  approveStockAudit,
  listStockAudits,
  getStockAuditById,
  cancelStockAudit
};
