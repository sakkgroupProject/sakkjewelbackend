const crypto = require('crypto');
const prisma = require('../../config/prisma');
const ApiError = require('../../utils/ApiError');

/**
 * Centralized Stock Update Service (Tenant + Branch + Movement Ledger)
 */
const updateStock = async (productId, quantityChange, options = {}) => {
  const {
    type, // 'purchase', 'sale', 'adjustment', 'refund'
    action,
    referenceId,
    referenceType,
    performedBy,
    notes,
    tx,
    costImpact,
    tenantId: explicitTenantId,
    storeId,
    preserveStatus = false
  } = options;

  const db = tx || prisma;

  const product = await db.product.findFirst({
    where: {
      id: productId,
      ...(explicitTenantId ? { tenantId: explicitTenantId } : {})
    },
    include: { metalDetails: true }
  });
  if (!product) throw ApiError.notFound('Product not found');

  const tenantId = explicitTenantId || product.tenantId;
  const beforeQuantity = product.stock;
  const afterQuantity = beforeQuantity + quantityChange;

  if (afterQuantity < 0) {
    throw ApiError.badRequest(`Insufficient stock for product ${product.sku || product.name}`);
  }

  const updateData = {
    stock: afterQuantity,
    ...(preserveStatus ? {} : { status: afterQuantity > 0 ? 'active' : 'sold' })
  };

  if (type === 'purchase' && costImpact && afterQuantity > 0) {
    if (Number(product.purchasePrice) > 0) {
      const existingValue = beforeQuantity * Number(product.purchasePrice);
      const newValue = quantityChange * costImpact;
      updateData.purchasePrice = (existingValue + newValue) / afterQuantity;
    } else {
      updateData.purchasePrice = costImpact;
    }
  }

  let updatedProduct;
  if (quantityChange < 0) {
    const absQty = Math.abs(quantityChange);
    // Atomic conditional decrement prevents concurrent overselling of unique pieces under READ COMMITTED
    const decRes = await db.product.updateMany({
      where: {
        id: productId,
        ...(explicitTenantId ? { tenantId: explicitTenantId } : {}),
        stock: { gte: absQty }
      },
      data: {
        stock: { decrement: absQty },
        ...(preserveStatus ? {} : { status: afterQuantity > 0 ? 'active' : 'sold' })
      }
    });
    if (!decRes || decRes.count === 0) {
      throw ApiError.badRequest(`Insufficient stock (concurrent modification) for product ${product.sku || product.name}`);
    }
    updatedProduct = await db.product.findFirst({ where: { id: productId } });
  } else {
    updatedProduct = await db.product.update({
      where: { id: productId },
      data: updateData
    });
  }

  if (storeId) {
    if (quantityChange < 0) {
      const absQty = Math.abs(quantityChange);
      const existingBal = await db.inventoryBalance.findUnique({
        where: { productId_storeId: { productId, storeId } }
      });
      if (existingBal) {
        const balDec = await db.inventoryBalance.updateMany({
          where: { productId, storeId, quantity: { gte: absQty } },
          data: { quantity: { decrement: absQty } }
        });
        if (!balDec || balDec.count === 0) {
          throw ApiError.badRequest(`Insufficient branch stock for product ${product.sku || product.name}`);
        }
      } else {
        await db.inventoryBalance.create({
          data: { tenantId, productId, storeId, quantity: 0 }
        });
      }
    } else {
      await db.inventoryBalance.upsert({
        where: { productId_storeId: { productId, storeId } },
        update: { quantity: { increment: quantityChange } },
        create: {
          tenantId,
          productId,
          storeId,
          quantity: Math.max(0, quantityChange)
        }
      });
    }
  }

  // Record unique stock movement transaction
  const unitNetWeight = product.metalDetails ? Number(product.metalDetails.netWeight || 0) : 0;
  await db.stockMovement.create({
    data: {
      tenantId,
      storeId: storeId || null,
      productId,
      transactionId: `MOV-${crypto.randomUUID()}`,
      movementType: type || 'adjustment',
      quantityDelta: quantityChange,
      weightDelta: unitNetWeight ? Number((unitNetWeight * quantityChange).toFixed(3)) : null,
      beforeQty: beforeQuantity,
      afterQty: afterQuantity,
      referenceType: referenceType || action || null,
      referenceId: referenceId || null,
      performedById: performedBy || null,
      notes: notes || null
    }
  });

  if (performedBy) {
    await db.audit.create({
      data: {
        tenantId,
        storeId: storeId || null,
        entityType: 'Product',
        entityId: productId,
        action: action || 'UPDATE_STOCK',
        changes: {
          type,
          beforeQuantity,
          afterQuantity,
          quantityChanged: quantityChange,
          costImpact: costImpact || Number(product.purchasePrice) || 0,
          referenceId,
          notes
        },
        performedById: performedBy
      }
    });
  }

  return updatedProduct;
};

const reserveProduct = async (productId, { customerId = null, quantity = 1, notes = '' }, performedBy, tenantId, storeId = null) => {
  const qty = parseInt(quantity, 10) || 1;
  if (qty <= 0) throw ApiError.badRequest('Reservation quantity must be positive');

  return await prisma.$transaction(async (tx) => {
    const product = await tx.product.findFirst({ where: { id: productId, tenantId, deletedAt: null } });
    if (!product) throw ApiError.notFound('Product not found');

    const resolvedStoreId = storeId || (product.shopId
      ? (await tx.store.findFirst({ where: { tenantId, shop_id: product.shopId }, select: { id: true } }))?.id || null
      : null);
    const effectiveStoreId = resolvedStoreId;
    if (effectiveStoreId) {
      let bal = await tx.inventoryBalance.findFirst({ where: { tenantId, productId, storeId: effectiveStoreId } });
      if (!bal) {
        bal = await tx.inventoryBalance.create({
          data: { tenantId, productId, storeId: effectiveStoreId, quantity: product.stock || 0, reservedQuantity: 0 }
        });
      }
      const available = Number(bal.quantity || 0) - Number(bal.reservedQuantity || 0);
      if (available < qty) {
        throw ApiError.badRequest(`Only ${available} unreserved unit(s) available to reserve`);
      }
      await tx.inventoryBalance.update({
        where: { id: bal.id },
        data: { reservedQuantity: { increment: qty } }
      });
    } else if (Number(product.stock || 0) < qty) {
      throw ApiError.badRequest('Insufficient stock to reserve');
    }

    await tx.stockMovement.create({
      data: {
        tenantId,
        storeId: effectiveStoreId || null,
        productId,
        transactionId: `RES-${crypto.randomUUID()}`,
        movementType: 'reserve',
        quantityDelta: 0,
        beforeQty: product.stock,
        afterQty: product.stock,
        referenceType: 'Customer',
        referenceId: customerId,
        performedById: performedBy || null,
        notes: notes || `Reserved ${qty} unit(s)${customerId ? ` for customer ${customerId}` : ''}`
      }
    });

    if (performedBy) {
      await tx.audit.create({
        data: {
          tenantId,
          storeId: effectiveStoreId || null,
          entityType: 'Product',
          entityId: productId,
          action: 'RESERVE_STOCK',
          changes: { quantity: qty, customerId, notes },
          performedById: performedBy
        }
      });
    }

    return { productId, storeId: effectiveStoreId, reservedQuantityDelta: qty, customerId };
  });
};

const releaseProductReservation = async (productId, { quantity = 1, notes = '' }, performedBy, tenantId, storeId = null) => {
  const qty = parseInt(quantity, 10) || 1;
  if (qty <= 0) throw ApiError.badRequest('Release quantity must be positive');

  return await prisma.$transaction(async (tx) => {
    const product = await tx.product.findFirst({ where: { id: productId, tenantId, deletedAt: null } });
    if (!product) throw ApiError.notFound('Product not found');

    const resolvedStoreId = storeId || (product.shopId
      ? (await tx.store.findFirst({ where: { tenantId, shop_id: product.shopId }, select: { id: true } }))?.id || null
      : null);
    const effectiveStoreId = resolvedStoreId;
    if (effectiveStoreId) {
      const bal = await tx.inventoryBalance.findFirst({ where: { tenantId, productId, storeId: effectiveStoreId } });
      const currentReserved = Number(bal?.reservedQuantity || 0);
      if (!bal || currentReserved < qty) {
        throw ApiError.badRequest(`Cannot release ${qty}; currently reserved: ${currentReserved}`);
      }
      await tx.inventoryBalance.update({
        where: { id: bal.id },
        data: { reservedQuantity: currentReserved - qty }
      });
    }

    await tx.stockMovement.create({
      data: {
        tenantId,
        storeId: effectiveStoreId || null,
        productId,
        transactionId: `REL-${crypto.randomUUID()}`,
        movementType: 'release_reservation',
        quantityDelta: 0,
        beforeQty: product.stock,
        afterQty: product.stock,
        performedById: performedBy || null,
        notes: notes || `Released ${qty} reserved unit(s)`
      }
    });

    return { productId, storeId: effectiveStoreId, releasedQuantity: qty };
  });
};

const printProductTag = async (productId, { format = 'BARCODE', reason = 'INITIAL' }, performedById, tenantId) => {
  const product = await prisma.product.findFirst({ where: { id: productId, tenantId, deletedAt: null } });
  if (!product) throw ApiError.notFound('Product not found');

  const tagId = product.tagNumber || product.barcode || product.sku || `TAG-${product.id.slice(0, 8).toUpperCase()}`;
  return await prisma.tagPrintLog.create({
    data: {
      tenantId,
      productId: product.id,
      tagId,
      format: String(format).toUpperCase(),
      reason,
      printedById: performedById
    }
  });
};

const getTagPrintHistory = async (productId, tenantId) => {
  return await prisma.tagPrintLog.findMany({
    where: { tenantId, productId },
    orderBy: { createdAt: 'desc' }
  });
};

module.exports = {
  updateStock,
  reserveProduct,
  releaseProductReservation,
  printProductTag,
  getTagPrintHistory
};
