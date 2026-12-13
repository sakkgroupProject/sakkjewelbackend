const crypto = require('crypto');
const prisma = require('../../config/prisma');
const ApiError = require('../../utils/ApiError');
const { toPureGoldGrams } = require('../../utils/purityHelper');

// ---------------------------------------------------------
// SHOWROOM COUNTER & SHIFT CASHIER SETTLEMENT
// ---------------------------------------------------------

const createCounter = async (tenantId, storeId, { code, name, assignedStaffId = null }) => {
  if (!storeId || !code || !name) throw ApiError.badRequest('storeId, counter code, and name are required');
  const cleanCode = String(code).trim().toUpperCase();
  const exists = await prisma.showroomCounter.findFirst({ where: { tenantId, storeId, code: cleanCode } });
  if (exists) throw ApiError.conflict(`Counter code "${cleanCode}" already exists in this branch`);

  return await prisma.showroomCounter.create({
    data: { tenantId, storeId, code: cleanCode, name: String(name).trim(), assignedStaffId }
  });
};

const listCounters = async (tenantId, storeId = null) => {
  return await prisma.showroomCounter.findMany({
    where: { tenantId, ...(storeId ? { storeId } : {}) }
  });
};

const updateCounter = async (tenantId, counterId, { name, assignedStaffId, status } = {}) => {
  const counter = await prisma.showroomCounter.findFirst({ where: { id: counterId, tenantId } });
  if (!counter) throw ApiError.notFound('Showroom counter not found');
  return await prisma.showroomCounter.update({
    where: { id: counter.id },
    data: {
      ...(name ? { name: String(name).trim() } : {}),
      ...(assignedStaffId !== undefined ? { assignedStaffId } : {}),
      ...(status ? { status } : {})
    }
  });
};

const deleteCounter = async (tenantId, counterId) => {
  const counter = await prisma.showroomCounter.findFirst({ where: { id: counterId, tenantId } });
  if (!counter) throw ApiError.notFound('Showroom counter not found');
  const openSessions = await prisma.counterSession.count({
    where: { tenantId, counterId: counter.id, status: 'open' }
  });
  if (openSessions > 0) {
    throw ApiError.badRequest('Close active counter shift before deleting counter');
  }
  await prisma.showroomCounter.delete({ where: { id: counter.id } });
  return { deleted: true, id: counter.id };
};

const listCounterSessions = async (tenantId, storeId = null, status = null) => {
  return await prisma.counterSession.findMany({
    where: {
      tenantId,
      ...(storeId ? { storeId } : {}),
      ...(status ? { status } : {})
    },
    orderBy: { openedAt: 'desc' },
    take: 100
  });
};

const openCounterSession = async (tenantId, storeId, counterId, staffId, openingCash = 0) => {
  const counter = await prisma.showroomCounter.findFirst({ where: { id: counterId, tenantId, storeId } });
  if (!counter) throw ApiError.notFound('Showroom counter not found in this branch');

  const alreadyOpen = await prisma.counterSession.findFirst({
    where: { tenantId, counterId, status: 'open' }
  });
  if (alreadyOpen) throw ApiError.conflict('Counter already has an active open shift');

  return await prisma.counterSession.create({
    data: {
      tenantId,
      storeId,
      counterId,
      staffId,
      openingCash: Number(openingCash || 0),
      status: 'open',
      openedAt: new Date()
    }
  });
};

const closeCounterSession = async (tenantId, sessionId, { closingCash, notes = '' }) => {
  const session = await prisma.counterSession.findFirst({ where: { id: sessionId, tenantId } });
  if (!session) throw ApiError.notFound('Counter session not found');
  if (session.status === 'closed') throw ApiError.badRequest('Counter session already closed');

  const shiftOrders = await prisma.pOSOrder.findMany({
    where: {
      tenantId,
      storeId: session.storeId,
      staffId: session.staffId,
      createdAt: { gte: session.openedAt },
      status: { not: 'cancelled' }
    }
  });
  const shiftCashCollected = shiftOrders.reduce((s, o) => s + Number(o.cashPaid || 0), 0);
  const expectedCash = Number((Number(session.openingCash || 0) + shiftCashCollected).toFixed(2));

  return await prisma.counterSession.update({
    where: { id: session.id },
    data: {
      closingCash: Number(closingCash ?? expectedCash),
      expectedCash,
      status: 'closed',
      closedAt: new Date(),
      notes
    }
  });
};

// ---------------------------------------------------------
// CUSTOMER METAL BANK / FINE-GOLD ACCOUNT
// ---------------------------------------------------------

const depositCustomerMetal = async (tenantId, { customerId, metalType = 'Gold', purity = '22K', grossGrams, notes = '' }, performedById) => {
  const gross = Number(grossGrams);
  if (!customerId || !gross || gross <= 0) throw ApiError.badRequest('customerId and positive grossGrams are required');

  const customer = await prisma.user.findFirst({ where: { id: customerId, tenantId } });
  if (!customer) throw ApiError.notFound('Customer not found');

  const pureGrams = Number(toPureGoldGrams(gross, purity).toFixed(4));

  return await prisma.$transaction(async (tx) => {
    let account = await tx.metalAccount.findFirst({
      where: { tenantId, customerId, purity: '24K' }
    });
    if (!account) {
      account = await tx.metalAccount.create({
        data: { tenantId, customerId, purity: '24K', balancePureGrams: 0 }
      });
    }

    const updated = await tx.metalAccount.update({
      where: { id: account.id },
      data: { balancePureGrams: Number((Number(account.balancePureGrams || 0) + pureGrams).toFixed(4)) }
    });

    await tx.metalAccountTransaction.create({
      data: {
        metalAccountId: account.id,
        type: 'deposit',
        metalType,
        purity,
        grossGrams: gross,
        pureGrams,
        notes: notes || `Deposited ${gross}g ${purity} (${pureGrams}g 24K fine)`,
        performedById
      }
    });

    return updated;
  });
};

const withdrawCustomerMetal = async (tenantId, { customerId, metalType = 'Gold', purity = '22K', grossGrams, notes = '' }, performedById) => {
  const gross = Number(grossGrams);
  if (!customerId || !gross || gross <= 0) throw ApiError.badRequest('customerId and positive grossGrams are required');

  const pureGrams = Number(toPureGoldGrams(gross, purity).toFixed(4));

  return await prisma.$transaction(async (tx) => {
    const account = await tx.metalAccount.findFirst({
      where: { tenantId, customerId, purity: '24K' }
    });
    if (!account || Number(account.balancePureGrams || 0) < pureGrams) {
      throw ApiError.badRequest(
        `Insufficient fine gold balance. Available: ${Number(account?.balancePureGrams || 0).toFixed(4)}g 24K`
      );
    }

    const updated = await tx.metalAccount.update({
      where: { id: account.id },
      data: { balancePureGrams: Number((Number(account.balancePureGrams) - pureGrams).toFixed(4)) }
    });

    await tx.metalAccountTransaction.create({
      data: {
        metalAccountId: account.id,
        type: 'withdrawal',
        metalType,
        purity,
        grossGrams: gross,
        pureGrams,
        notes: notes || `Withdrew ${gross}g ${purity} (${pureGrams}g 24K fine)`,
        performedById
      }
    });

    return updated;
  });
};

const getCustomerMetalAccount = async (tenantId, customerId) => {
  return await prisma.metalAccount.findMany({
    where: { tenantId, customerId },
    include: { transactions: true }
  });
};

const assignOrMoveCounterStock = async (tenantId, storeId, { productId, fromCounterId = null, toCounterId, quantity = 1 }, performedById) => {
  if (!storeId || !productId || !toCounterId) {
    throw ApiError.badRequest('storeId, productId, and toCounterId are required');
  }

  return await prisma.$transaction(async (tx) => {
    const [product, toCounter] = await Promise.all([
      tx.product.findFirst({ where: { id: productId, tenantId, deletedAt: null } }),
      tx.showroomCounter.findFirst({ where: { id: toCounterId, tenantId, storeId } })
    ]);
    if (!product) throw ApiError.notFound('Product not found');
    if (!toCounter) throw ApiError.notFound('Target showroom counter not found in this branch');

    let bal = await tx.inventoryBalance.findFirst({ where: { tenantId, productId, storeId } });
    if (!bal) {
      bal = await tx.inventoryBalance.create({
        data: { tenantId, productId, storeId, counterId: toCounterId, quantity: product.stock || 0 }
      });
    } else {
      bal = await tx.inventoryBalance.update({
        where: { id: bal.id },
        data: { counterId: toCounterId }
      });
    }

    await tx.stockMovement.create({
      data: {
        tenantId,
        storeId,
        productId,
        transactionId: `CTR-${crypto.randomUUID()}`,
        movementType: 'counter_transfer',
        quantityDelta: 0,
        beforeQty: product.stock || 0,
        afterQty: product.stock || 0,
        referenceType: 'ShowroomCounter',
        referenceId: toCounterId,
        performedById: performedById || null,
        notes: `Tray move${fromCounterId ? ` from ${fromCounterId}` : ''} to counter ${toCounter.code} (${quantity} unit(s))`
      }
    });

    return { inventoryBalance: bal, counter: toCounter };
  });
};

module.exports = {
  createCounter,
  listCounters,
  updateCounter,
  deleteCounter,
  listCounterSessions,
  openCounterSession,
  closeCounterSession,
  assignOrMoveCounterStock,
  depositCustomerMetal,
  withdrawCustomerMetal,
  getCustomerMetalAccount
};
