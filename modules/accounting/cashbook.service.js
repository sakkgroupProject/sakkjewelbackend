const prisma = require('../../config/prisma');
const ApiError = require('../../utils/ApiError');

const resolveStoreRecord = async (db, shopOrStoreId, tenantId = null) => {
  if (!shopOrStoreId) throw ApiError.badRequest('Branch / Shop ID is required');
  const store = await db.store.findFirst({
    where: {
      ...(tenantId ? { tenantId } : {}),
      OR: [{ id: String(shopOrStoreId) }, { shop_id: String(shopOrStoreId) }]
    }
  });
  if (!store) throw ApiError.forbidden(`Branch not found or unauthorized: ${shopOrStoreId}`);
  return store;
};

const getCashbookByDate = async (shop_id, date, tenantId = null) => {
  const store = await resolveStoreRecord(prisma, shop_id, tenantId);
  const startOfDay = new Date(date || Date.now());
  startOfDay.setHours(0, 0, 0, 0);
  const nextDay = new Date(startOfDay);
  nextDay.setDate(nextDay.getDate() + 1);

  const entries = await prisma.cashbook.findMany({
    where: {
      tenantId: store.tenantId,
      storeId: store.id,
      date: {
        gte: startOfDay,
        lt: nextDay
      }
    },
    orderBy: { createdAt: 'desc' }
  });

  let totalCashIn = 0;
  let totalCashOut = 0;
  let physicalCashIn = 0;
  let physicalCashOut = 0;
  let nonCashCollections = 0;

  entries.forEach((entry) => {
    const amt = Number(entry.amount || 0);
    const src = String(entry.source || '').toLowerCase();
    const isNonCash = src.endsWith('_upi') || src.endsWith('_card') || src.endsWith('_bank') || src.endsWith('_credit') || src.endsWith('_neft') || src.endsWith('_rtgs');
    if (entry.type === 'cash_in') {
      totalCashIn += amt;
      if (isNonCash) nonCashCollections += amt;
      else physicalCashIn += amt;
    }
    if (entry.type === 'cash_out') {
      totalCashOut += amt;
      if (!isNonCash) physicalCashOut += amt;
    }
  });

  return {
    storeId: store.id,
    shop_id: store.shop_id,
    entries,
    summary: {
      totalCashIn,
      totalCashOut,
      netBalance: totalCashIn - totalCashOut,
      physicalCashIn,
      physicalCashOut,
      physicalCashNetBalance: physicalCashIn - physicalCashOut,
      nonCashCollections
    }
  };
};

const closeDay = async (shop_id, date, performedById, tenantId = null) => {
  const store = await resolveStoreRecord(prisma, shop_id, tenantId);
  const targetDate = new Date(date || Date.now());
  const summaryData = await getCashbookByDate(store.id, targetDate, store.tenantId);

  const closureEntry = await prisma.cashbook.create({
    data: {
      tenantId: store.tenantId,
      storeId: store.id,
      date: targetDate,
      type: 'cash_in',
      amount: 0,
      source: 'day_close',
      notes: `Day closed. Cash In: ₹${summaryData.summary.totalCashIn}, Cash Out: ₹${summaryData.summary.totalCashOut}, Net: ₹${summaryData.summary.netBalance}`,
      performedById
    }
  });

  return { ...summaryData, closureEntry };
};

const updateCashbookOnEventPrisma = async (shop_id, amount, paymentMethod, source = 'sale', tx = null) => {
  const db = tx || prisma;

  let type = 'cash_in';
  if (source === 'refund' || source === 'vendor_payment' || source === 'expense') {
    type = 'cash_out';
  }

  const store = await resolveStoreRecord(db, shop_id, null);

  let adminId = null;
  const admin = await db.user.findFirst({
    where: {
      tenantId: store.tenantId,
      role: { in: ['business_owner', 'tenant_admin', 'admin', 'branch_manager', 'store_manager', 'cashier'] },
      isActive: true
    }
  });
  if (admin) adminId = admin.id;
  if (!adminId) {
    const anyUser = await db.user.findFirst({ where: { tenantId: store.tenantId } });
    if (anyUser) adminId = anyUser.id;
    else throw new Error('No user found in tenant to record Cashbook entry.');
  }

  return await db.cashbook.create({
    data: {
      tenantId: store.tenantId,
      storeId: store.id,
      date: new Date(),
      type,
      amount: Number(amount),
      source: `${source}_${paymentMethod}`,
      performedById: adminId
    }
  });
};

module.exports = {
  getCashbookByDate,
  closeDay,
  updateCashbookOnEventPrisma
};
