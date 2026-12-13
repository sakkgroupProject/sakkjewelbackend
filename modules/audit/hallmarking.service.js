const prisma = require('../../config/prisma');
const ApiError = require('../../utils/ApiError');
const { nextBranchDocumentNumber } = require('../../utils/businessSnapshot');
const cashbookService = require('../accounting/cashbook.service');

const BIS_HUID_REGEX = /^[A-Z0-9]{6}$/;

const normalizeHuid = (huid) => (huid ? String(huid).trim().toUpperCase() : '');

const isValidBisHuid = (huid) => BIS_HUID_REGEX.test(normalizeHuid(huid));

/**
 * Validate a BIS 6-character alphanumeric HUID (covers mandatory Gold & Silver rules).
 */
const assertValidBisHuid = (huid, metalType = 'Gold') => {
  const clean = normalizeHuid(huid);
  if (!clean) {
    throw ApiError.badRequest(`BIS HUID is required for stamped ${metalType} jewellery`);
  }
  if (!BIS_HUID_REGEX.test(clean)) {
    throw ApiError.badRequest(`Invalid BIS HUID "${clean}". Must be exactly 6 uppercase alphanumeric characters (e.g. AB12CD).`);
  }
  return clean;
};

/**
 * Create an AHC Hallmarking Batch Challan & dispatch SKUs to Assaying & Hallmarking Centre
 */
const createHallmarkBatch = async (tenantId, storeId, payload = {}, userId) => {
  const {
    ahcName,
    ahcLicenseNo = null,
    metalType = 'Gold',
    productIds = [],
    notes = '',
    dispatchDate = null
  } = payload;

  if (!ahcName) throw ApiError.badRequest('Assaying & Hallmarking Centre (ahcName) is required');
  if (!Array.isArray(productIds) || productIds.length === 0) {
    throw ApiError.badRequest('At least one productId is required to create an AHC Hallmarking Challan');
  }

  return await prisma.$transaction(async (tx) => {
    const challanNumber = storeId
      ? await nextBranchDocumentNumber({
          tenantId,
          storeId,
          docType: 'AHC_HALLMARK',
          prefix: 'AHC',
          padLength: 4
        })
      : `AHC-${Date.now()}`;

    const itemsData = [];
    for (const pid of productIds) {
      const prod = await tx.product.findFirst({
        where: { id: pid, tenantId, deletedAt: null },
        include: { metalDetails: true }
      });
      if (!prod) throw ApiError.notFound(`Product ${pid} not found in your shop`);

      const itemMetal = prod.metalDetails?.metalType || metalType;
      itemsData.push({
        productId: prod.id,
        metalType: itemMetal,
        purity: prod.metalDetails?.purity || (itemMetal === 'Silver' ? '92.5' : '22K'),
        grossWeight: Number(prod.metalDetails?.grossWeight || 0),
        status: 'pending'
      });

      await tx.product.update({
        where: { id: prod.id },
        data: { internalState: 'AT_AHC' }
      });

      await tx.stockMovement.create({
        data: {
          tenantId,
          storeId: storeId || null,
          productId: prod.id,
          transactionId: `AHC-${crypto.randomUUID()}`,
          movementType: 'adjustment',
          quantityDelta: 0,
          weightDelta: Number(prod.metalDetails?.netWeight || 0),
          beforeQty: prod.stock,
          afterQty: prod.stock,
          referenceType: 'HallmarkBatch',
          notes: `Dispatched to ${ahcName} (${challanNumber})`,
          performedById: userId
        }
      });
    }

    return await tx.hallmarkBatch.create({
      data: {
        tenantId,
        storeId: storeId || null,
        challanNumber,
        ahcName: String(ahcName).trim(),
        ahcLicenseNo: ahcLicenseNo ? String(ahcLicenseNo).trim().toUpperCase() : null,
        metalType,
        status: 'sent',
        dispatchDate: dispatchDate ? new Date(dispatchDate) : new Date(),
        notes,
        createdById: userId,
        items: { create: itemsData }
      },
      include: { items: true }
    });
  });
};

const listHallmarkBatches = async (tenantId, storeId = null) => {
  return await prisma.hallmarkBatch.findMany({
    where: { tenantId, ...(storeId ? { storeId } : {}) },
    include: { items: true },
    orderBy: { createdAt: 'desc' }
  });
};

/**
 * Record BIS stamped HUIDs + photo verification returning from AHC & post hallmarking fee
 */
const completeHallmarkBatch = async (tenantId, batchId, payload = {}, userId) => {
  const { items = [], hallmarkingFee = 0, feePaymentMethod = 'cash', notes = '' } = payload;
  if (!Array.isArray(items) || items.length === 0) {
    throw ApiError.badRequest('Stamped hallmark items array is required');
  }

  return await prisma.$transaction(async (tx) => {
    const batch = await tx.hallmarkBatch.findFirst({
      where: { id: batchId, tenantId },
      include: { items: true }
    });
    if (!batch) throw ApiError.notFound('Hallmark batch challan not found');

    let stampedCount = 0;
    let rejectedCount = 0;

    for (const entry of items) {
      const targetItem = batch.items.find(
        (i) => i.id === entry.itemId || i.productId === entry.productId
      );
      if (!targetItem) {
        throw ApiError.notFound(`Product ${entry.productId || entry.itemId} not part of batch ${batch.challanNumber}`);
      }

      const outcome = entry.status === 'rejected' ? 'rejected' : 'hallmarked';
      if (outcome === 'hallmarked') {
        const cleanHuid = assertValidBisHuid(entry.huid, targetItem.metalType || batch.metalType);
        const dupHuid = await tx.product.findFirst({
          where: { tenantId, huid: cleanHuid, id: { not: targetItem.productId } }
        });
        if (dupHuid) {
          throw ApiError.conflict(`Duplicate HUID "${cleanHuid}": already assigned to SKU ${dupHuid.sku}`);
        }

        await tx.hallmarkItem.update({
          where: { id: targetItem.id },
          data: {
            huid: cleanHuid,
            status: 'hallmarked',
            photoUrl: entry.photoUrl || null,
            remarks: entry.remarks || 'BIS HUID Stamped',
            verifiedAt: new Date()
          }
        });

        const existingProd = await tx.product.findFirst({ where: { id: targetItem.productId, tenantId: batch.tenantId }, select: { categoryAttributes: true } });
        const existingAttrs = existingProd?.categoryAttributes && typeof existingProd.categoryAttributes === 'object'
          ? existingProd.categoryAttributes
          : {};
        await tx.product.updateMany({
          where: { id: targetItem.productId, tenantId: batch.tenantId },
          data: {
            huid: cleanHuid,
            internalState: 'AVAILABLE',
            categoryAttributes: {
              ...existingAttrs,
              ...(entry.photoUrl ? { huidPhotoUrl: entry.photoUrl } : {}),
              hallmarkChallan: batch.challanNumber,
              ahcLicenseNo: batch.ahcLicenseNo || null
            }
          }
        });
        stampedCount += 1;
      } else {
        await tx.hallmarkItem.update({
          where: { id: targetItem.id },
          data: {
            status: 'rejected',
            photoUrl: entry.photoUrl || null,
            remarks: entry.remarks || 'Rejected by AHC assay',
            verifiedAt: new Date()
          }
        });

        await tx.product.updateMany({
          where: { id: targetItem.productId, tenantId: batch.tenantId },
          data: { internalState: 'QUARANTINE' }
        });
        rejectedCount += 1;
      }
    }

    const totalBatchesResolved = stampedCount + rejectedCount;
    const nextStatus = rejectedCount === batch.items.length
      ? 'rejected'
      : (totalBatchesResolved >= batch.items.length ? 'hallmarked' : 'partially_hallmarked');

    const feeAmt = Number(hallmarkingFee || 0);
    if (feeAmt > 0) {
      if (feePaymentMethod === 'cash' && batch.storeId && cashbookService.updateCashbookOnEventPrisma) {
        await cashbookService.updateCashbookOnEventPrisma(batch.storeId, feeAmt, 'cash', 'expense', tx);
      }
      if (tx.accountingEntry) {
        const creditCode = feePaymentMethod === 'cash' ? '1001_CASH' : '1002_BANK';
        const creditName = feePaymentMethod === 'cash' ? 'Branch Cash in Hand' : 'Branch Bank Account';
        await tx.accountingEntry.createMany({
          data: [
            {
              tenantId,
              storeId: batch.storeId || null,
              voucherType: 'EXPENSE',
              voucherNumber: batch.challanNumber,
              accountCode: '5020_HALLMARKING_FEE',
              accountName: 'BIS AHC Hallmarking Charges',
              debit: feeAmt,
              credit: 0,
              referenceType: 'HallmarkBatch',
              referenceId: batch.id,
              narration: `Hallmarking fee for ${batch.challanNumber} (${batch.ahcName})`,
              createdById: userId
            },
            {
              tenantId,
              storeId: batch.storeId || null,
              voucherType: 'EXPENSE',
              voucherNumber: batch.challanNumber,
              accountCode: creditCode,
              accountName: creditName,
              debit: 0,
              credit: feeAmt,
              referenceType: 'HallmarkBatch',
              referenceId: batch.id,
              narration: `Hallmarking fee paid (${batch.challanNumber})`,
              createdById: userId
            }
          ]
        });
      }
    }

    return await tx.hallmarkBatch.update({
      where: { id: batch.id },
      data: {
        status: nextStatus,
        completedDate: new Date(),
        totalFees: Number((Number(batch.totalFees || 0) + feeAmt).toFixed(2)),
        notes: notes ? `${batch.notes ? batch.notes + ' | ' : ''}${notes}` : batch.notes
      },
      include: { items: true }
    });
  });
};

/**
 * Verify HUID format + tenant registry + AHC hallmark proof
 */
const verifyProductHuid = async (tenantId, huidCode) => {
  const clean = normalizeHuid(huidCode);
  const formatValid = isValidBisHuid(clean);
  const product = await prisma.product.findFirst({
    where: { tenantId, huid: clean },
    include: { metalDetails: true }
  });
  let hallmarkItem = null;
  let batch = null;
  if (prisma.hallmarkItem && prisma.hallmarkBatch) {
    const tenantBatches = await prisma.hallmarkBatch.findMany({ where: { tenantId } });
    const batchById = new Map(tenantBatches.map((b) => [b.id, b]));
    const items = await prisma.hallmarkItem.findMany({ where: { huid: clean }, orderBy: { verifiedAt: 'desc' } });
    hallmarkItem = items.find((i) => batchById.has(i.batchId)) || null;
    batch = hallmarkItem ? batchById.get(hallmarkItem.batchId) || null : null;
  }

  return {
    huid: clean,
    formatValid,
    registeredInCatalog: Boolean(product),
    metalType: hallmarkItem?.metalType || product?.metalDetails?.metalType || null,
    purity: hallmarkItem?.purity || product?.metalDetails?.purity || null,
    ahcVerified: Boolean(hallmarkItem && hallmarkItem.status === 'hallmarked' && batch),
    ahcName: batch?.ahcName || null,
    ahcLicenseNo: batch?.ahcLicenseNo || null,
    challanNumber: batch?.challanNumber || null,
    photoUrl: hallmarkItem?.photoUrl || product?.categoryAttributes?.huidPhotoUrl || null,
    product: product ? { id: product.id, sku: product.sku, name: product.name, stock: product.stock } : null
  };
};

module.exports = {
  BIS_HUID_REGEX,
  normalizeHuid,
  isValidBisHuid,
  assertValidBisHuid,
  createHallmarkBatch,
  listHallmarkBatches,
  completeHallmarkBatch,
  verifyProductHuid
};
