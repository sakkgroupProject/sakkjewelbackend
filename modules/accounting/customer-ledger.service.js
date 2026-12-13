const prisma = require('../../config/prisma');

const recordTransactionPrisma = async (data, tx = null) => {
  const {
    tenantId: explicitTenantId,
    storeId,
    customerId,
    type,
    amount,
    transactionType,
    referenceId,
    referenceModel,
    paymentMethod,
    notes,
    performedBy
  } = data;

  const db = tx || prisma;

  const user = await db.user.findFirst({
    where: {
      id: customerId,
      ...(explicitTenantId ? { tenantId: explicitTenantId } : {})
    }
  });
  if (!user) throw new Error('Customer not found');

  const tenantId = explicitTenantId || user.tenantId;
  const beforeBalance = user.outstandingBalance ? Number(user.outstandingBalance) : 0;
  const newBalance = type === 'debit' ? beforeBalance + Number(amount) : beforeBalance - Number(amount);

  const ledgerEntry = await db.customerLedger.create({
    data: {
      tenantId,
      storeId: storeId || null,
      customerId,
      type,
      amount: Number(amount),
      runningBalance: newBalance,
      transactionType,
      referenceId,
      referenceModel,
      paymentMethod,
      notes,
      performedById: performedBy
    }
  });

  const updateData = { outstandingBalance: newBalance };
  if (transactionType === 'payment') {
    updateData.lastPaymentDate = new Date();
  }

  await db.user.update({
    where: { id: customerId },
    data: updateData
  });

  return ledgerEntry;
};

const getCustomerStatement = async (customerId, params = {}, tenantId = null) => {
  const { startDate, endDate, limit = 50, skip = 0 } = params;

  const where = {
    customerId,
    ...(tenantId ? { tenantId } : {})
  };
  if (startDate || endDate) {
    where.createdAt = {};
    if (startDate) where.createdAt.gte = new Date(startDate);
    if (endDate) where.createdAt.lte = new Date(endDate);
  }

  return await prisma.customerLedger.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    take: Number(limit),
    skip: Number(skip),
    include: { performedBy: { select: { name: true } } }
  });
};

module.exports = {
  recordTransactionPrisma,
  getCustomerStatement
};
