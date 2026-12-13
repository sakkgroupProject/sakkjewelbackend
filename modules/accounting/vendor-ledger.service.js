const prisma = require('../../config/prisma');
const ApiError = require('../../utils/ApiError');
const { validateAndCheckDuplicateUtr, isNeftOrBankTransfer } = require('../../utils/utrValidator');
const cashbookService = require('./cashbook.service');

const recordTransaction = async (data, tx = null) => {
  const {
    tenantId: explicitTenantId,
    vendorId,
    type,
    amount,
    transactionType,
    referenceId,
    paymentMethod,
    notes,
    performedBy
  } = data;

  const db = tx || prisma;

  const vendor = await db.vendor.findFirst({
    where: { id: vendorId, ...(explicitTenantId ? { tenantId: explicitTenantId } : {}) }
  });
  if (!vendor) throw new Error('Vendor not found');

  const tenantId = explicitTenantId || vendor.tenantId;
  const numericAmount = Number(amount);
  const beforeBalance = vendor.outstandingBalance ? Number(vendor.outstandingBalance) : 0;
  const beforeAdvance = vendor.advanceBalance ? Number(vendor.advanceBalance) : 0;

  let newBalance = beforeBalance;
  let newAdvance = beforeAdvance;

  if (transactionType === 'advance') {
    newAdvance = beforeAdvance + numericAmount;
  } else if (transactionType === 'advance_adjustment') {
    newAdvance = Math.max(0, beforeAdvance - numericAmount);
    newBalance = beforeBalance - numericAmount;
  } else {
    newBalance = type === 'credit' ? beforeBalance + numericAmount : beforeBalance - numericAmount;
  }

  const ledgerEntry = await db.vendorLedger.create({
    data: {
      tenantId,
      vendorId,
      type,
      amount: numericAmount,
      runningBalance: newBalance,
      transactionType,
      referenceId,
      notes: (notes || '') + (paymentMethod ? ` | Paid via ${paymentMethod}` : '') + (performedBy ? ` | By ${performedBy}` : '')
    }
  });

  await db.vendor.update({
    where: { id: vendorId },
    data: {
      outstandingBalance: newBalance,
      advanceBalance: newAdvance
    }
  });

  return ledgerEntry;
};

/**
 * Record Vendor Bill Payment or Advance Payment with Cashbook + Double-Entry Accounting
 */
const recordVendorPayment = async ({
  tenantId,
  storeId = null,
  vendorId,
  amount,
  paymentMethod = 'cash',
  utrNumber = null,
  isAdvance = false,
  notes = '',
  performedBy
}) => {
  const numericAmount = Number(amount);
  if (!vendorId) throw ApiError.badRequest('Vendor ID is required');
  if (!numericAmount || numericAmount <= 0) throw ApiError.badRequest('Payment amount must be greater than zero');

  return await prisma.$transaction(async (tx) => {
    const method = String(paymentMethod || 'cash').toLowerCase();
    let finalNotes = notes || (isAdvance ? 'Vendor advance payment' : 'Vendor payable settlement');

    if (isNeftOrBankTransfer(method)) {
      const cleanUtr = await validateAndCheckDuplicateUtr(tx, utrNumber, method.toUpperCase(), tenantId);
      finalNotes = `${finalNotes} | UTR:${cleanUtr}`;
    }

    const entry = await recordTransaction(
      {
        tenantId,
        vendorId,
        type: 'debit',
        amount: numericAmount,
        transactionType: isAdvance ? 'advance' : 'payment',
        paymentMethod: method,
        notes: finalNotes,
        performedBy
      },
      tx
    );

    if (storeId && method === 'cash' && cashbookService.updateCashbookOnEventPrisma) {
      await cashbookService.updateCashbookOnEventPrisma(storeId, numericAmount, 'cash', 'vendor_payment', tx);
    }

    const debitCode = isAdvance ? '1500_VENDOR_ADVANCE' : '2001_AP';
    const debitName = isAdvance ? 'Advance to Suppliers' : 'Accounts Payable (Vendor)';
    const creditCode = method === 'cash' ? '1001_CASH' : '1002_BANK';
    const creditName = method === 'cash' ? 'Branch Cash in Hand' : 'Branch Bank Account';
    const voucherNumber = `VPAY-${Date.now()}`;

    await tx.accountingEntry.createMany({
      data: [
        {
          tenantId,
          storeId,
          voucherType: 'PAYMENT',
          voucherNumber,
          accountCode: debitCode,
          accountName: debitName,
          debit: numericAmount,
          credit: 0,
          referenceType: 'VendorLedger',
          referenceId: entry.id,
          narration: finalNotes,
          createdById: performedBy
        },
        {
          tenantId,
          storeId,
          voucherType: 'PAYMENT',
          voucherNumber,
          accountCode: creditCode,
          accountName: creditName,
          debit: 0,
          credit: numericAmount,
          referenceType: 'VendorLedger',
          referenceId: entry.id,
          narration: finalNotes,
          createdById: performedBy
        }
      ]
    });

    return entry;
  });
};

const getVendorStatement = async (vendorId, params = {}, tenantId = null) => {
  const { startDate, endDate, limit = 50, skip = 0 } = params;

  const where = {
    vendorId,
    ...(tenantId ? { tenantId } : {})
  };
  if (startDate || endDate) {
    where.createdAt = {};
    if (startDate) where.createdAt.gte = new Date(startDate);
    if (endDate) where.createdAt.lte = new Date(endDate);
  }

  return await prisma.vendorLedger.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    take: Number(limit),
    skip: Number(skip)
  });
};

module.exports = {
  recordTransaction,
  recordVendorPayment,
  getVendorStatement
};
