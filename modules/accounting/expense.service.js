const prisma = require('../../config/prisma');
const ApiError = require('../../utils/ApiError');
const { updateCashbookOnEventPrisma } = require('./cashbook.service');
const { assertPeriodUnlocked } = require('./accounting.service');

const resolveTenantStore = async (db, rawStore, tenantId) => {
  const store = await db.store.findFirst({
    where: {
      ...(tenantId ? { tenantId } : {}),
      OR: [{ id: String(rawStore) }, { shop_id: String(rawStore) }]
    }
  });
  if (!store) throw ApiError.forbidden('Branch not found or unauthorized for expense');
  return store;
};

const createExpense = async (expenseData, userId) => {
  const amount = Number(expenseData.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw ApiError.badRequest('Expense amount must be a positive number');
  }
  const expenseDate = expenseData.date ? new Date(expenseData.date) : new Date();
  if (expenseData.tenantId) {
    await assertPeriodUnlocked(expenseData.tenantId, expenseDate);
  }

  return await prisma.$transaction(async (tx) => {
    const tenantId = expenseData.tenantId;
    const rawStore = expenseData.storeId || expenseData.shop_id;
    const store = await resolveTenantStore(tx, rawStore, tenantId);
    await assertPeriodUnlocked(store.tenantId, expenseDate);

    const expense = await tx.expense.create({
      data: {
        tenantId: store.tenantId,
        storeId: store.id,
        category: expenseData.category || 'misc',
        amount,
        date: expenseDate,
        notes: expenseData.notes,
        performedById: userId
      }
    });

    await updateCashbookOnEventPrisma(store.id, amount, 'cash', 'expense', tx);

    // Double-entry accounting rows
    await tx.accountingEntry.createMany({
      data: [
        {
          tenantId: store.tenantId,
          storeId: store.id,
          voucherType: 'PAYMENT',
          accountCode: `5000_EXP_${String(expenseData.category || 'MISC').toUpperCase()}`,
          accountName: `Expense - ${expenseData.category || 'Misc'}`,
          debit: amount,
          credit: 0,
          referenceType: 'Expense',
          referenceId: expense.id,
          narration: expenseData.notes || 'Branch expense',
          createdById: userId
        },
        {
          tenantId: store.tenantId,
          storeId: store.id,
          voucherType: 'PAYMENT',
          accountCode: '1001_CASH',
          accountName: 'Branch Cash in Hand',
          debit: 0,
          credit: amount,
          referenceType: 'Expense',
          referenceId: expense.id,
          narration: expenseData.notes || 'Branch expense paid',
          createdById: userId
        }
      ]
    });

    return expense;
  });
};

const getExpenseAnalytics = async (shop_id, startDate, endDate, tenantId = null) => {
  let storeFilter = {};
  if (shop_id && shop_id !== 'all') {
    const store = await prisma.store.findFirst({
      where: {
        ...(tenantId ? { tenantId } : {}),
        OR: [{ id: String(shop_id) }, { shop_id: String(shop_id) }]
      }
    });
    if (store) storeFilter.storeId = store.id;
  }

  const where = {
    ...(tenantId ? { tenantId } : {}),
    ...storeFilter
  };
  if (startDate || endDate) {
    where.date = {};
    if (startDate) where.date.gte = new Date(startDate);
    if (endDate) where.date.lte = new Date(endDate);
  }

  const expenses = await prisma.expense.groupBy({
    by: ['category'],
    where,
    _sum: { amount: true },
    _count: { id: true }
  });

  return expenses.map((e) => ({
    _id: e.category,
    total: e._sum.amount,
    count: e._count.id
  }));
};

const listExpenses = async (tenantId, { storeId = null, category = null, startDate = null, endDate = null, page = 1, limit = 50 } = {}) => {
  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const take = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));
  const skip = (pageNum - 1) * take;

  const where = { tenantId };
  if (storeId && storeId !== 'all') {
    const store = await resolveTenantStore(prisma, storeId, tenantId);
    where.storeId = store.id;
  }
  if (category && category !== 'all') where.category = category;
  if (startDate || endDate) {
    where.date = {};
    if (startDate) where.date.gte = new Date(startDate);
    if (endDate) where.date.lte = new Date(endDate);
  }

  const [items, total] = await Promise.all([
    prisma.expense.findMany({ where, orderBy: { date: 'desc' }, skip, take }),
    prisma.expense.count({ where })
  ]);
  return { items, total, page: pageNum, limit: take };
};

const updateExpense = async (tenantId, expenseId, updates = {}, userId) => {
  const existing = await prisma.expense.findFirst({ where: { id: expenseId, tenantId } });
  if (!existing) throw ApiError.notFound('Expense not found');

  await assertPeriodUnlocked(tenantId, existing.date);
  const nextDate = updates.date ? new Date(updates.date) : existing.date;
  await assertPeriodUnlocked(tenantId, nextDate);

  const nextAmount = updates.amount !== undefined ? Number(updates.amount) : Number(existing.amount);
  if (!Number.isFinite(nextAmount) || nextAmount <= 0) {
    throw ApiError.badRequest('Expense amount must be a positive number');
  }
  const delta = Number((nextAmount - Number(existing.amount)).toFixed(2));
  const nextCategory = updates.category || existing.category;

  return await prisma.$transaction(async (tx) => {
    const updated = await tx.expense.update({
      where: { id: existing.id },
      data: {
        category: nextCategory,
        amount: nextAmount,
        date: nextDate,
        notes: updates.notes !== undefined ? updates.notes : existing.notes
      }
    });

    if (Math.abs(delta) >= 0.01) {
      const cashDirection = delta > 0 ? 'expense' : 'expense_reversal';
      await updateCashbookOnEventPrisma(existing.storeId, Math.abs(delta), 'cash', cashDirection, tx);
      await tx.accountingEntry.createMany({
        data: [
          {
            tenantId,
            storeId: existing.storeId,
            voucherType: 'JOURNAL',
            accountCode: `5000_EXP_${String(nextCategory).toUpperCase()}`,
            accountName: `Expense Adjustment - ${nextCategory}`,
            debit: delta > 0 ? delta : 0,
            credit: delta < 0 ? Math.abs(delta) : 0,
            referenceType: 'Expense',
            referenceId: existing.id,
            narration: updates.notes || `Expense amount adjusted (${existing.amount} -> ${nextAmount})`,
            createdById: userId
          },
          {
            tenantId,
            storeId: existing.storeId,
            voucherType: 'JOURNAL',
            accountCode: '1001_CASH',
            accountName: 'Branch Cash in Hand',
            debit: delta < 0 ? Math.abs(delta) : 0,
            credit: delta > 0 ? delta : 0,
            referenceType: 'Expense',
            referenceId: existing.id,
            narration: `Cash adjustment for expense ${existing.id}`,
            createdById: userId
          }
        ]
      });
    }
    return updated;
  });
};

const deleteExpense = async (tenantId, expenseId, userId) => {
  const existing = await prisma.expense.findFirst({ where: { id: expenseId, tenantId } });
  if (!existing) throw ApiError.notFound('Expense not found');
  await assertPeriodUnlocked(tenantId, existing.date);

  const amt = Number(existing.amount);
  return await prisma.$transaction(async (tx) => {
    await updateCashbookOnEventPrisma(existing.storeId, amt, 'cash', 'expense_reversal', tx);
    await tx.accountingEntry.createMany({
      data: [
        {
          tenantId,
          storeId: existing.storeId,
          voucherType: 'JOURNAL',
          accountCode: `5000_EXP_${String(existing.category || 'MISC').toUpperCase()}`,
          accountName: `Expense Reversal - ${existing.category || 'Misc'}`,
          debit: 0,
          credit: amt,
          referenceType: 'Expense',
          referenceId: existing.id,
          narration: `Reversed deleted expense: ${existing.notes || existing.category}`,
          createdById: userId
        },
        {
          tenantId,
          storeId: existing.storeId,
          voucherType: 'JOURNAL',
          accountCode: '1001_CASH',
          accountName: 'Branch Cash in Hand',
          debit: amt,
          credit: 0,
          referenceType: 'Expense',
          referenceId: existing.id,
          narration: `Cash restored from deleted expense ${existing.id}`,
          createdById: userId
        }
      ]
    });

    await tx.expense.delete({ where: { id: existing.id } });
    return { deleted: true, id: existing.id, reversedAmount: amt };
  });
};

module.exports = {
  createExpense,
  listExpenses,
  updateExpense,
  deleteExpense,
  getExpenseAnalytics
};
