const prisma = require('../../config/prisma');
const ApiError = require('../../utils/ApiError');
const { forEachChunk } = require('../../utils/pagination');

const DEFAULT_COA = [
  { code: '1001_CASH', name: 'Branch Cash in Hand', type: 'ASSET' },
  { code: '1002_BANK', name: 'Branch Bank / Card / UPI', type: 'ASSET' },
  { code: '1005_PETTY_CASH', name: 'Branch Petty Cash Box', type: 'ASSET' },
  { code: '1200_AR', name: 'Accounts Receivable (Udhar)', type: 'ASSET' },
  { code: '1300_INVENTORY', name: 'jewellery Stock Inventory', type: 'ASSET' },
  { code: '1320_WIP_MANUFACTURING', name: 'Work-In-Progress Manufacturing Inventory', type: 'ASSET' },
  { code: '1400_GST_INPUT', name: 'GST Input Tax Credit (ITC)', type: 'ASSET' },
  { code: '1500_VENDOR_ADVANCE', name: 'Advance to Suppliers', type: 'ASSET' },
  { code: '2001_AP', name: 'Accounts Payable (Vendor)', type: 'LIABILITY' },
  { code: '2002_KARIGAR_AP', name: 'Karigar Labour Payable', type: 'LIABILITY' },
  { code: '2100_CUSTOMER_ADVANCE', name: 'Customer Advances / Schemes Applied', type: 'LIABILITY' },
  { code: '2105_SCHEME_PAYABLE_REFUND', name: 'Scheme Closure / Refund Payable', type: 'LIABILITY' },
  { code: '2110_GIFT_VOUCHER_LIABILITY', name: 'Gift Voucher Deferred Liability', type: 'LIABILITY' },
  { code: '2200_GST_OUTPUT', name: 'GST Output Payable', type: 'LIABILITY' },
  { code: '2210_TDS_PAYABLE', name: 'TDS Payable', type: 'LIABILITY' },
  { code: '2215_TCS_PAYABLE', name: 'TCS Payable', type: 'LIABILITY' },
  { code: '2310_GOLD_METAL_LOAN', name: 'Gold Metal Loan Liability (GML)', type: 'LIABILITY' },
  { code: '3001_CAPITAL', name: 'Owner Capital & Retained Earnings', type: 'EQUITY' },
  { code: '4001_SALES', name: 'jewellery Sales Revenue', type: 'INCOME' },
  { code: '4100_REPAIR_SERVICE', name: 'Repair & Polishing Service Revenue', type: 'INCOME' },
  { code: '4200_RETURN_DEDUCTION', name: 'Return Restocking / Melting Deduction', type: 'INCOME' },
  { code: '4210_METAL_RATE_GAIN', name: 'Gold Rate Fluctuation Gain', type: 'INCOME' },
  { code: '5000_EXP_MISC', name: 'General Showroom Expenses', type: 'EXPENSE' },
  { code: '5010_LOYALTY_DISCOUNT', name: 'Customer Loyalty Redemption', type: 'EXPENSE' },
  { code: '5020_HALLMARKING_FEE', name: 'BIS AHC Hallmarking Charges', type: 'EXPENSE' },
  { code: '5030_ROUNDOFF', name: 'Invoice Round-Off Adjustment', type: 'EXPENSE' },
  { code: '5100_KARIGAR_LABOUR', name: 'Karigar Manufacturing Labour Expense', type: 'EXPENSE' },
  { code: '5100_SALARY_EXPENSE', name: 'Staff Payroll & Commission Expense', type: 'EXPENSE' },
  { code: '5200_COGS', name: 'Cost of jewellery Sold', type: 'EXPENSE' },
  { code: '5210_METAL_RATE_VARIANCE', name: 'Gold Rate Fluctuation Loss', type: 'EXPENSE' },
  { code: '5300_INTEREST_EXPENSE', name: 'Financing & GML Interest Expense', type: 'EXPENSE' },
  { code: '5310_QC_WRITEOFF', name: 'Damaged Stock QC Write-Off', type: 'EXPENSE' }
];

const classifyAccountType = (code, accountMap) => {
  if (accountMap?.has(code)) return accountMap.get(code).type;
  const prefix = String(code || '').charAt(0);
  if (prefix === '1') return 'ASSET';
  if (prefix === '2') return 'LIABILITY';
  if (prefix === '3') return 'EQUITY';
  if (prefix === '4') return 'INCOME';
  if (prefix === '5') return 'EXPENSE';
  return 'EXPENSE';
};

const ensureDefaultChartOfAccounts = async (tenantId) => {
  const existing = await prisma.chartOfAccount.findMany({ where: { tenantId } });
  const existingCodes = new Set(existing.map((a) => a.code));

  for (const acct of DEFAULT_COA) {
    if (!existingCodes.has(acct.code)) {
      await prisma.chartOfAccount.create({
        data: { tenantId, code: acct.code, name: acct.name, type: acct.type, isSystem: true }
      });
    }
  }
  return await prisma.chartOfAccount.findMany({ where: { tenantId }, orderBy: { code: 'asc' } });
};

const createAccount = async (tenantId, { code, name, type, accountType }) => {
  const resolvedType = type || accountType;
  if (!code || !name || !['ASSET', 'LIABILITY', 'EQUITY', 'INCOME', 'EXPENSE'].includes(resolvedType)) {
    throw ApiError.badRequest('Valid account code, name, and type (ASSET, LIABILITY, EQUITY, INCOME, EXPENSE) are required');
  }
  const cleanCode = String(code).trim().toUpperCase();
  const exists = await prisma.chartOfAccount.findFirst({ where: { tenantId, code: cleanCode } });
  if (exists) throw ApiError.conflict(`Account code "${cleanCode}" already exists`);

  return await prisma.chartOfAccount.create({
    data: { tenantId, code: cleanCode, name: String(name).trim(), type: resolvedType, isSystem: false }
  });
};

const updateAccount = async (tenantId, accountId, { name, isActive }) => {
  const acct = await prisma.chartOfAccount.findFirst({ where: { id: accountId, tenantId } });
  if (!acct) throw ApiError.notFound('Chart of account entry not found');
  return await prisma.chartOfAccount.update({
    where: { id: acct.id },
    data: {
      ...(name ? { name: String(name).trim() } : {}),
      ...(isActive !== undefined ? { isActive: Boolean(isActive) } : {})
    }
  });
};

const deleteAccount = async (tenantId, accountId) => {
  const acct = await prisma.chartOfAccount.findFirst({ where: { id: accountId, tenantId } });
  if (!acct) throw ApiError.notFound('Chart of account entry not found');
  if (acct.isSystem) throw ApiError.badRequest('System accounts cannot be deleted');
  const usageCount = await prisma.accountingEntry.count({ where: { tenantId, accountCode: acct.code } });
  if (usageCount > 0) {
    throw ApiError.badRequest(`Account "${acct.code}" has ${usageCount} posted entries; deactivate it instead of deleting`);
  }
  await prisma.chartOfAccount.delete({ where: { id: acct.id } });
  return { deleted: true, id: acct.id };
};

const assertPeriodUnlocked = async (tenantId, targetDate = new Date()) => {
  const d = new Date(targetDate);
  const locked = await prisma.fiscalPeriod.findFirst({
    where: {
      tenantId,
      isLocked: true,
      startDate: { lte: d },
      endDate: { gte: d }
    }
  });
  if (locked) {
    throw ApiError.forbidden(`Accounting period "${locked.name}" is locked. Reopen the period to post changes.`);
  }
};

const upsertFiscalPeriod = async (tenantId, { name, startDate, endDate, isLocked = false }, userId) => {
  if (!name || !startDate || !endDate) {
    throw ApiError.badRequest('Period name, startDate, and endDate are required');
  }
  const existing = await prisma.fiscalPeriod.findFirst({ where: { tenantId, name } });
  if (existing) {
    return await prisma.fiscalPeriod.update({
      where: { id: existing.id },
      data: {
        startDate: new Date(startDate),
        endDate: new Date(endDate),
        isLocked: Boolean(isLocked),
        lockedAt: isLocked ? new Date() : null,
        lockedById: isLocked ? userId : null
      }
    });
  }
  return await prisma.fiscalPeriod.create({
    data: {
      tenantId,
      name,
      startDate: new Date(startDate),
      endDate: new Date(endDate),
      isLocked: Boolean(isLocked),
      lockedAt: isLocked ? new Date() : null,
      lockedById: isLocked ? userId : null
    }
  });
};

const listFiscalPeriods = async (tenantId) => {
  return await prisma.fiscalPeriod.findMany({ where: { tenantId }, orderBy: { startDate: 'desc' } });
};

/**
 * Create a manual controlled Journal Voucher or Contra Entry (Cash <-> Bank)
 */
const createJournalVoucher = async (tenantId, storeId = null, payload, userId) => {
  const { voucherType = 'JOURNAL', voucherDate, narration = '', lines = [] } = payload;
  if (!['JOURNAL', 'CONTRA', 'PAYMENT', 'RECEIPT', 'DEBIT_NOTE', 'CREDIT_NOTE'].includes(voucherType)) {
    throw ApiError.badRequest('Invalid voucherType. Allowed: JOURNAL, CONTRA, PAYMENT, RECEIPT, DEBIT_NOTE, CREDIT_NOTE');
  }
  if (!Array.isArray(lines) || lines.length < 2) {
    throw ApiError.badRequest('At least 2 lines (debit and credit) are required');
  }

  const totalDebit = Number(lines.reduce((s, l) => s + Number(l.debit || 0), 0).toFixed(2));
  const totalCredit = Number(lines.reduce((s, l) => s + Number(l.credit || 0), 0).toFixed(2));
  if (totalDebit <= 0 || Math.abs(totalDebit - totalCredit) > 0.01) {
    throw ApiError.badRequest(`Unbalanced voucher: Total Debit (₹${totalDebit}) must equal Total Credit (₹${totalCredit})`);
  }

  const effectiveDate = voucherDate ? new Date(voucherDate) : new Date();
  await assertPeriodUnlocked(tenantId, effectiveDate);

  const count = await prisma.journalVoucher.count({ where: { tenantId } });
  const prefix = voucherType === 'CONTRA' ? 'CNT' : 'JV';
  const voucherNumber = `${prefix}-${new Date(effectiveDate).getFullYear()}-${String(count + 1).padStart(5, '0')}`;

  return await prisma.$transaction(async (tx) => {
    const voucher = await tx.journalVoucher.create({
      data: {
        tenantId,
        storeId,
        voucherNumber,
        voucherType,
        voucherDate: effectiveDate,
        totalAmount: totalDebit,
        narration,
        lines,
        createdById: userId
      }
    });

    await tx.accountingEntry.createMany({
      data: lines.map((line) => ({
        tenantId,
        storeId,
        entryDate: effectiveDate,
        voucherType,
        voucherNumber,
        accountCode: line.accountCode,
        accountName: line.accountName || line.accountCode,
        debit: Number(line.debit || 0),
        credit: Number(line.credit || 0),
        referenceType: 'JournalVoucher',
        referenceId: voucher.id,
        narration: narration || `${voucherType} ${voucherNumber}`,
        createdById: userId
      }))
    });

    return voucher;
  });
};

const listJournalVouchers = async (tenantId, { storeId = null, voucherType = null, page = 1, limit = 50 } = {}) => {
  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const take = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));
  const skip = (pageNum - 1) * take;
  const where = {
    tenantId,
    ...(storeId ? { storeId } : {}),
    ...(voucherType && voucherType !== 'all' ? { voucherType } : {})
  };
  const [items, total] = await Promise.all([
    prisma.journalVoucher.findMany({ where, orderBy: { voucherDate: 'desc' }, skip, take }),
    prisma.journalVoucher.count({ where })
  ]);
  return { items, total, page: pageNum, limit: take };
};

const reverseJournalVoucher = async (tenantId, voucherId, reason = 'Manual reversal', userId) => {
  const voucher = await prisma.journalVoucher.findFirst({ where: { id: voucherId, tenantId } });
  if (!voucher) throw ApiError.notFound('Journal voucher not found');
  await assertPeriodUnlocked(tenantId, voucher.voucherDate);

  const revNumber = `REV-${voucher.voucherNumber}`;
  const alreadyReversed = await prisma.journalVoucher.findFirst({
    where: { tenantId, voucherNumber: revNumber }
  });
  if (alreadyReversed) {
    throw ApiError.conflict(`Voucher "${voucher.voucherNumber}" has already been reversed (${revNumber})`);
  }

  const lines = Array.isArray(voucher.lines) ? voucher.lines : [];
  const reversedLines = lines.map((l) => ({
    accountCode: l.accountCode,
    accountName: l.accountName,
    debit: Number(l.credit || 0),
    credit: Number(l.debit || 0)
  }));

  return await prisma.$transaction(async (tx) => {
    const revVoucher = await tx.journalVoucher.create({
      data: {
        tenantId,
        storeId: voucher.storeId || null,
        voucherNumber: revNumber,
        voucherType: voucher.voucherType,
        voucherDate: new Date(),
        totalAmount: Number(voucher.totalAmount || 0),
        narration: `Reversal of ${voucher.voucherNumber}: ${reason}`,
        lines: reversedLines,
        createdById: userId
      }
    });

    if (reversedLines.length > 0) {
      await tx.accountingEntry.createMany({
        data: reversedLines.map((line) => ({
          tenantId,
          storeId: voucher.storeId || null,
          entryDate: new Date(),
          voucherType: voucher.voucherType,
          voucherNumber: revNumber,
          accountCode: line.accountCode,
          accountName: line.accountName || line.accountCode,
          debit: Number(line.debit || 0),
          credit: Number(line.credit || 0),
          referenceType: 'JournalVoucher',
          referenceId: revVoucher.id,
          narration: `Reversal of ${voucher.voucherNumber}: ${reason}`,
          createdById: userId
        }))
      });
    }
    return revVoucher;
  });
};

const getTrialBalance = async (tenantId, storeId = null, startDate = null, endDate = null) => {
  const coa = await ensureDefaultChartOfAccounts(tenantId);
  const coaMap = new Map(coa.map((a) => [a.code, a]));

  const where = {
    tenantId,
    ...(storeId ? { storeId } : {})
  };
  if (endDate) {
    where.entryDate = { lte: new Date(endDate) };
  }

  const summary = new Map();

  await forEachChunk(
    prisma.accountingEntry,
    { where, batchSize: 1000, maxBatches: 100 },
    async (entries) => {
      for (const row of entries) {
        if (!summary.has(row.accountCode)) {
          summary.set(row.accountCode, {
            accountCode: row.accountCode,
            accountName: coaMap.get(row.accountCode)?.name || row.accountName,
            accountType: classifyAccountType(row.accountCode, coaMap),
            debit: 0,
            credit: 0
          });
        }
        const item = summary.get(row.accountCode);
        item.debit = Number((item.debit + Number(row.debit || 0)).toFixed(2));
        item.credit = Number((item.credit + Number(row.credit || 0)).toFixed(2));
      }
    }
  );

  const accounts = Array.from(summary.values()).sort((a, b) => a.accountCode.localeCompare(b.accountCode));
  const totalDebit = Number(accounts.reduce((s, a) => s + a.debit, 0).toFixed(2));
  const totalCredit = Number(accounts.reduce((s, a) => s + a.credit, 0).toFixed(2));

  return {
    accounts,
    totalDebit,
    totalCredit,
    isBalanced: Math.abs(totalDebit - totalCredit) < 0.05
  };
};

const getGeneralLedger = async (tenantId, accountCode, storeId = null, startDate = null, endDate = null, options = {}) => {
  const where = {
    tenantId,
    ...(accountCode ? { accountCode } : {}),
    ...(storeId ? { storeId } : {})
  };
  if (startDate || endDate) {
    where.entryDate = {};
    if (startDate) where.entryDate.gte = new Date(startDate);
    if (endDate) where.entryDate.lte = new Date(endDate);
  }

  const limit = Math.min(Number(options?.limit) || 2000, 5000);
  const skip = Math.max(Number(options?.offset) || 0, 0);

  const rows = await prisma.accountingEntry.findMany({
    where,
    orderBy: [{ entryDate: 'asc' }, { createdAt: 'asc' }],
    take: limit,
    skip
  });

  let running = 0;
  return rows.map((r) => {
    running = Number((running + Number(r.debit || 0) - Number(r.credit || 0)).toFixed(2));
    return { ...r, runningBalance: running };
  });
};

const getFinancialStatements = async (tenantId, storeId = null, startDate = null, endDate = null) => {
  // P&L uses period-scoped income/expense if startDate is supplied; Balance Sheet uses cumulative position up to endDate
  const tb = await getTrialBalance(tenantId, storeId, null, endDate);
  let periodIncome = null;
  let periodExpenses = null;
  if (startDate) {
    const pWhere = {
      tenantId,
      ...(storeId ? { storeId } : {}),
      entryDate: { gte: new Date(startDate), ...(endDate ? { lte: new Date(endDate) } : {}) }
    };
    const coa = await ensureDefaultChartOfAccounts(tenantId);
    const coaMap = new Map(coa.map((a) => [a.code, a]));
    const pMap = new Map();
    await forEachChunk(
      prisma.accountingEntry,
      { where: pWhere, batchSize: 1000, maxBatches: 100 },
      async (entries) => {
        for (const row of entries) {
          const type = classifyAccountType(row.accountCode, coaMap);
          if (type !== 'INCOME' && type !== 'EXPENSE') continue;
          if (!pMap.has(row.accountCode)) {
            pMap.set(row.accountCode, {
              accountCode: row.accountCode,
              accountName: coaMap.get(row.accountCode)?.name || row.accountName,
              accountType: type,
              debit: 0,
              credit: 0
            });
          }
          const item = pMap.get(row.accountCode);
          item.debit = Number((item.debit + Number(row.debit || 0)).toFixed(2));
          item.credit = Number((item.credit + Number(row.credit || 0)).toFixed(2));
        }
      }
    );
    const pList = Array.from(pMap.values()).sort((a, b) => a.accountCode.localeCompare(b.accountCode));
    periodIncome = pList.filter((a) => a.accountType === 'INCOME').map((a) => ({ ...a, balance: Number((a.credit - a.debit).toFixed(2)) }));
    periodExpenses = pList.filter((a) => a.accountType === 'EXPENSE').map((a) => ({ ...a, balance: Number((a.debit - a.credit).toFixed(2)) }));
  }

  const income = [];
  const expenses = [];
  const assets = [];
  const liabilities = [];
  const equity = [];

  for (const acct of tb.accounts) {
    if (acct.accountType === 'INCOME') {
      income.push({ ...acct, balance: Number((acct.credit - acct.debit).toFixed(2)) });
    } else if (acct.accountType === 'EXPENSE') {
      expenses.push({ ...acct, balance: Number((acct.debit - acct.credit).toFixed(2)) });
    } else if (acct.accountType === 'ASSET') {
      assets.push({ ...acct, balance: Number((acct.debit - acct.credit).toFixed(2)) });
    } else if (acct.accountType === 'LIABILITY') {
      liabilities.push({ ...acct, balance: Number((acct.credit - acct.debit).toFixed(2)) });
    } else if (acct.accountType === 'EQUITY') {
      equity.push({ ...acct, balance: Number((acct.credit - acct.debit).toFixed(2)) });
    }
  }

  const plIncome = periodIncome || income;
  const plExpenses = periodExpenses || expenses;
  const totalIncome = Number(plIncome.reduce((s, a) => s + a.balance, 0).toFixed(2));
  const totalExpenses = Number(plExpenses.reduce((s, a) => s + a.balance, 0).toFixed(2));
  const netProfit = Number((totalIncome - totalExpenses).toFixed(2));
  const cumulativeRetainedProfit = Number(
    (income.reduce((s, a) => s + a.balance, 0) - expenses.reduce((s, a) => s + a.balance, 0)).toFixed(2)
  );

  const totalAssets = Number(assets.reduce((s, a) => s + a.balance, 0).toFixed(2));
  const totalLiabilities = Number(liabilities.reduce((s, a) => s + a.balance, 0).toFixed(2));
  const totalEquityBase = Number(equity.reduce((s, a) => s + a.balance, 0).toFixed(2));
  const totalLiabilitiesAndEquity = Number((totalLiabilities + totalEquityBase + cumulativeRetainedProfit).toFixed(2));

  return {
    profitAndLoss: {
      income: plIncome,
      expenses: plExpenses,
      totalIncome,
      totalExpenses,
      netProfit
    },
    balanceSheet: {
      assets,
      liabilities,
      equity,
      retainedEarningsOrProfit: cumulativeRetainedProfit,
      totalAssets,
      totalLiabilities,
      totalEquity: Number((totalEquityBase + cumulativeRetainedProfit).toFixed(2)),
      totalLiabilitiesAndEquity,
      isBalanced: Math.abs(totalAssets - totalLiabilitiesAndEquity) < 0.05
    },
    trialBalance: tb
  };
};

const getAgingReport = async (tenantId, type = 'receivables') => {
  const now = Date.now();
  const buckets = { '0_30': 0, '31_60': 0, '61_90': 0, '90_plus': 0, total: 0 };
  const entities = [];

  if (type === 'payables') {
    const vendors = await prisma.vendor.findMany({
      where: { tenantId, isActive: true, outstandingBalance: { gt: 0 } },
      take: 2000
    });
    for (const v of vendors) {
      const latestLedger = await prisma.vendorLedger.findFirst({
        where: { tenantId, vendorId: v.id, type: 'credit' },
        orderBy: { createdAt: 'desc' }
      });
      const days = Math.floor((now - new Date(latestLedger?.createdAt || v.updatedAt || v.createdAt).getTime()) / 86400000);
      const amt = Number(v.outstandingBalance || 0);
      const bucket = days <= 30 ? '0_30' : days <= 60 ? '31_60' : days <= 90 ? '61_90' : '90_plus';
      buckets[bucket] = Number((buckets[bucket] + amt).toFixed(2));
      buckets.total = Number((buckets.total + amt).toFixed(2));
      entities.push({ id: v.id, name: v.name, phone: v.phone, days, bucket, amount: amt });
    }
  } else {
    const customers = await prisma.user.findMany({
      where: { tenantId, deletedAt: null, outstandingBalance: { gt: 0 } },
      take: 2000
    });
    for (const c of customers) {
      const latestLedger = await prisma.customerLedger.findFirst({
        where: { tenantId, customerId: c.id, type: 'debit' },
        orderBy: { createdAt: 'desc' }
      });
      const days = Math.floor((now - new Date(latestLedger?.createdAt || c.updatedAt || c.createdAt).getTime()) / 86400000);
      const amt = Number(c.outstandingBalance || 0);
      const bucket = days <= 30 ? '0_30' : days <= 60 ? '31_60' : days <= 90 ? '61_90' : '90_plus';
      buckets[bucket] = Number((buckets[bucket] + amt).toFixed(2));
      buckets.total = Number((buckets.total + amt).toFixed(2));
      entities.push({ id: c.id, name: c.name, phone: c.phone, days, bucket, amount: amt });
    }
  }

  return { type, buckets, entities };
};

const importBankStatements = async (tenantId, storeId = null, entries = []) => {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw ApiError.badRequest('entries array is required');
  }

  const created = [];
  for (const row of entries) {
    const rec = await prisma.bankStatementEntry.create({
      data: {
        tenantId,
        storeId: storeId || row.storeId || null,
        statementDate: row.statementDate ? new Date(row.statementDate) : new Date(),
        description: row.description || 'Bank statement line',
        reference: row.reference || null,
        debit: Number(row.debit || 0),
        credit: Number(row.credit || 0),
        isReconciled: false
      }
    });
    created.push(rec);
  }
  return created;
};

const listBankStatements = async (tenantId, storeId = null) => {
  return await prisma.bankStatementEntry.findMany({
    where: { tenantId, ...(storeId ? { storeId } : {}) },
    orderBy: { statementDate: 'desc' }
  });
};

const reconcileBankEntry = async (tenantId, statementEntryId, matchedEntryId) => {
  const stmt = await prisma.bankStatementEntry.findFirst({ where: { id: statementEntryId, tenantId } });
  if (!stmt) throw ApiError.notFound('Bank statement entry not found');

  if (matchedEntryId) {
    const acctEntry = await prisma.accountingEntry.findFirst({ where: { id: matchedEntryId, tenantId } });
    if (!acctEntry) throw ApiError.notFound('Matching accounting entry not found in tenant ledger');
  }

  return await prisma.bankStatementEntry.update({
    where: { id: stmt.id },
    data: { matchedEntryId: matchedEntryId || null, isReconciled: true }
  });
};

const deleteBankStatementEntry = async (tenantId, statementEntryId) => {
  const stmt = await prisma.bankStatementEntry.findFirst({ where: { id: statementEntryId, tenantId } });
  if (!stmt) throw ApiError.notFound('Bank statement entry not found');
  if (stmt.isReconciled) {
    throw ApiError.badRequest('Reconciled bank statement entries cannot be deleted');
  }
  await prisma.bankStatementEntry.delete({ where: { id: stmt.id } });
  return { deleted: true, id: stmt.id };
};

const getCashFlowStatement = async (tenantId, storeId = null, startDate, endDate) => {
  const where = { tenantId, ...(storeId ? { storeId } : {}) };
  if (startDate || endDate) {
    where.entryDate = {};
    if (startDate) where.entryDate.gte = new Date(startDate);
    if (endDate) where.entryDate.lte = new Date(endDate);
  }
  let operatingInflow = 0;
  let operatingOutflow = 0;
  let investingOutflow = 0;
  let financingInflow = 0;

  await forEachChunk(
    prisma.accountingEntry,
    { where, batchSize: 1000, maxBatches: 100 },
    async (entries) => {
      for (const e of entries) {
        const netBankOrCash =
          e.accountCode === '1001_CASH' || e.accountCode === '1002_BANK'
            ? Number(e.debit || 0) - Number(e.credit || 0)
            : 0;
        if (netBankOrCash === 0) continue;

        if (e.voucherType === 'PURCHASE' || e.referenceType === 'RawMetalStock') {
          investingOutflow += Math.abs(Math.min(0, netBankOrCash));
        } else if (e.referenceType === 'Scheme' || e.accountCode === '3001_CAPITAL') {
          financingInflow += netBankOrCash;
        } else if (netBankOrCash > 0) {
          operatingInflow += netBankOrCash;
        } else {
          operatingOutflow += Math.abs(netBankOrCash);
        }
      }
    }
  );

  const netOperating = Number((operatingInflow - operatingOutflow).toFixed(2));
  const netInvesting = Number((-investingOutflow).toFixed(2));
  const netFinancing = Number(financingInflow.toFixed(2));
  return {
    operating: { inflow: Number(operatingInflow.toFixed(2)), outflow: Number(operatingOutflow.toFixed(2)), net: netOperating },
    investing: { outflow: Number(investingOutflow.toFixed(2)), net: netInvesting },
    financing: { net: netFinancing },
    netCashChange: Number((netOperating + netInvesting + netFinancing).toFixed(2))
  };
};

const getBranchProfitability = async (tenantId, startDate, endDate) => {
  const [stores, coa] = await Promise.all([
    prisma.store.findMany({ where: { tenantId } }),
    ensureDefaultChartOfAccounts(tenantId)
  ]);
  const coaMap = new Map(coa.map((c) => [c.code, c]));

  const where = { tenantId };
  if (startDate || endDate) {
    where.entryDate = {};
    if (startDate) where.entryDate.gte = new Date(startDate);
    if (endDate) where.entryDate.lte = new Date(endDate);
  }
  const entries = await prisma.accountingEntry.findMany({ where });

  const byStore = new Map();
  for (const st of stores) {
    byStore.set(st.id, { storeId: st.id, storeName: st.name, shopCode: st.shop_id, income: 0, expense: 0, netProfit: 0 });
  }

  for (const e of entries) {
    if (!e.storeId) continue;
    const row = byStore.get(e.storeId) || { storeId: e.storeId, storeName: e.storeId, shopCode: '', income: 0, expense: 0, netProfit: 0 };
    const t = classifyAccountType(e.accountCode, coaMap);
    if (t === 'INCOME') row.income += Number(e.credit || 0) - Number(e.debit || 0);
    if (t === 'EXPENSE') row.expense += Number(e.debit || 0) - Number(e.credit || 0);
    row.netProfit = Number((row.income - row.expense).toFixed(2));
    byStore.set(e.storeId, row);
  }

  return Array.from(byStore.values()).map((r) => ({
    ...r,
    income: Number(r.income.toFixed(2)),
    expense: Number(r.expense.toFixed(2))
  }));
};

const closeFiscalYear = async (tenantId, { name, code, startDate, endDate }, performedById) => {
  const periodName = String(name || code || '').trim();
  if (!periodName || !startDate || !endDate) {
    throw ApiError.badRequest('Fiscal period name/code, startDate, and endDate are required');
  }

  const statements = await getFinancialStatements(tenantId, null, startDate, endDate);
  const netProfit = Number(statements?.profitAndLoss?.netProfit || 0);

  return await prisma.$transaction(async (tx) => {
    const voucherNumber = `FYCLOSE-${periodName}-${Date.now()}`;
    const closingEntryDate = new Date(endDate);
    if (Math.abs(netProfit) > 0.009) {
      await tx.accountingEntry.createMany({
        data: [
          {
            tenantId,
            voucherType: 'JOURNAL',
            voucherNumber,
            entryDate: closingEntryDate,
            accountCode: '4001_SALES',
            accountName: 'Year-End P&L Closing Summary',
            debit: netProfit > 0 ? netProfit : 0,
            credit: netProfit < 0 ? Math.abs(netProfit) : 0,
            referenceType: 'FiscalPeriod',
            referenceId: periodName,
            narration: `Close FY ${periodName} P&L to Retained Earnings`,
            createdById: performedById
          },
          {
            tenantId,
            voucherType: 'JOURNAL',
            voucherNumber,
            entryDate: closingEntryDate,
            accountCode: '3001_CAPITAL',
            accountName: 'Owner Capital & Retained Earnings',
            debit: netProfit < 0 ? Math.abs(netProfit) : 0,
            credit: netProfit > 0 ? netProfit : 0,
            referenceType: 'FiscalPeriod',
            referenceId: periodName,
            narration: `Carry forward net profit ₹${netProfit} for FY ${periodName}`,
            createdById: performedById
          }
        ]
      });
    }

    const existing = await tx.fiscalPeriod.findFirst({ where: { tenantId, name: periodName } });
    const periodData = {
      tenantId,
      name: periodName,
      startDate: new Date(startDate),
      endDate: new Date(endDate),
      isLocked: true,
      lockedAt: new Date(),
      lockedById: performedById,
      closedAt: new Date()
    };
    const period = existing
      ? await tx.fiscalPeriod.update({ where: { id: existing.id }, data: periodData })
      : await tx.fiscalPeriod.create({ data: periodData });

    return { period, closedNetProfit: netProfit, closingVoucher: voucherNumber };
  });
};

const postSimpleSaleAccounting = async ({
  tx,
  tenantId,
  storeId,
  referenceType,
  referenceId,
  voucherNumber,
  grandTotal,
  gstAmount = 0,
  paymentMode = 'cash',
  staffId,
  narration = '',
  isReversal = false
}) => {
  const { updateCashbookOnEventPrisma } = require('./cashbook.service');
  const totalAmt = Number(grandTotal || 0);
  if (totalAmt <= 0) return;

  const gstAmt = Math.min(totalAmt, Math.max(0, Number(gstAmount || 0)));
  const taxableAmt = Number((totalAmt - gstAmt).toFixed(2));
  const modeLower = String(paymentMode || 'cash').toLowerCase();

  let debitAccountCode = '1002_BANK';
  let debitAccountName = 'Branch Bank / Card / UPI';
  if (modeLower === 'cash') {
    debitAccountCode = '1001_CASH';
    debitAccountName = 'Branch Cash in Hand';
  } else if (modeLower === 'credit' || modeLower === 'udhar') {
    debitAccountCode = '1200_AR';
    debitAccountName = 'Accounts Receivable (Udhar)';
  }

  if (modeLower === 'cash' && storeId) {
    await updateCashbookOnEventPrisma(
      storeId,
      totalAmt,
      'cash',
      isReversal ? 'refund' : 'sale',
      tx
    );
  }

  const rows = [
    {
      tenantId,
      storeId: storeId || null,
      voucherType: isReversal ? 'CREDIT_NOTE' : 'SALES',
      voucherNumber,
      accountCode: debitAccountCode,
      accountName: debitAccountName,
      debit: isReversal ? 0 : totalAmt,
      credit: isReversal ? totalAmt : 0,
      referenceType,
      referenceId,
      narration: narration || `${referenceType} ${voucherNumber}`,
      createdById: staffId
    }
  ];

  if (taxableAmt > 0) {
    rows.push({
      tenantId,
      storeId: storeId || null,
      voucherType: isReversal ? 'CREDIT_NOTE' : 'SALES',
      voucherNumber,
      accountCode: '4001_SALES',
      accountName: 'jewellery Sales Revenue',
      debit: isReversal ? taxableAmt : 0,
      credit: isReversal ? 0 : taxableAmt,
      referenceType,
      referenceId,
      narration: narration || `${referenceType} net revenue`,
      createdById: staffId
    });
  }

  if (gstAmt > 0) {
    rows.push({
      tenantId,
      storeId: storeId || null,
      voucherType: isReversal ? 'CREDIT_NOTE' : 'SALES',
      voucherNumber,
      accountCode: '2200_GST_OUTPUT',
      accountName: 'GST Output Payable',
      debit: isReversal ? gstAmt : 0,
      credit: isReversal ? 0 : gstAmt,
      referenceType,
      referenceId,
      narration: narration || `${referenceType} GST output`,
      createdById: staffId
    });
  }

  await tx.accountingEntry.createMany({ data: rows });
};

/**
 * Post balanced Online E-Commerce Order sale & COGS GL when Razorpay payment captures.
 */
const postOnlineOrderSaleAccounting = async ({ tx, order, performedById = null }) => {
  if (!tx?.accountingEntry || !order?.tenantId) return;
  const existing = await tx.accountingEntry.findFirst({
    where: { tenantId: order.tenantId, referenceType: 'Order', referenceId: order.id, voucherType: 'SALES' }
  });
  if (existing) return;

  const grandTotal = Number(order.grandTotal || 0);
  if (grandTotal <= 0) return;
  const taxTotal = Number(order.taxTotal || 0);
  const netSales = Number(Math.max(0, grandTotal - taxTotal).toFixed(2));
  const actor = performedById || order.userId;

  const rows = [
    {
      tenantId: order.tenantId,
      storeId: order.storeId || null,
      voucherType: 'SALES',
      voucherNumber: order.orderNumber || order.id,
      accountCode: '1002_BANK',
      accountName: 'Razorpay / Online Bank Settlement',
      debit: grandTotal,
      credit: 0,
      referenceType: 'Order',
      referenceId: order.id,
      narration: `Online Order ${order.orderNumber} captured`,
      createdById: actor
    }
  ];
  if (netSales > 0) {
    rows.push({
      tenantId: order.tenantId,
      storeId: order.storeId || null,
      voucherType: 'SALES',
      voucherNumber: order.orderNumber || order.id,
      accountCode: '4001_SALES',
      accountName: 'Online jewellery Sales Revenue',
      debit: 0,
      credit: netSales,
      referenceType: 'Order',
      referenceId: order.id,
      narration: `Online Order ${order.orderNumber} revenue`,
      createdById: actor
    });
  }
  if (taxTotal > 0) {
    rows.push({
      tenantId: order.tenantId,
      storeId: order.storeId || null,
      voucherType: 'SALES',
      voucherNumber: order.orderNumber || order.id,
      accountCode: '2200_GST_OUTPUT',
      accountName: 'GST Output Payable',
      debit: 0,
      credit: taxTotal,
      referenceType: 'Order',
      referenceId: order.id,
      narration: `Online Order ${order.orderNumber} GST`,
      createdById: actor
    });
  }

  const orderItems = order.items || (tx.orderItem ? await tx.orderItem.findMany({ where: { orderId: order.id }, include: { product: true } }) : []);
  const totalCost = Number(
    (orderItems || []).reduce((sum, it) => sum + Number(it.product?.purchasePrice || 0) * Number(it.quantity || 1), 0).toFixed(2)
  );
  if (totalCost > 0) {
    rows.push(
      {
        tenantId: order.tenantId,
        storeId: order.storeId || null,
        voucherType: 'SALES',
        voucherNumber: order.orderNumber || order.id,
        accountCode: '5200_COGS',
        accountName: 'Cost of jewellery Sold',
        debit: totalCost,
        credit: 0,
        referenceType: 'Order',
        referenceId: order.id,
        narration: `COGS for Online Order ${order.orderNumber}`,
        createdById: actor
      },
      {
        tenantId: order.tenantId,
        storeId: order.storeId || null,
        voucherType: 'SALES',
        voucherNumber: order.orderNumber || order.id,
        accountCode: '1300_INVENTORY',
        accountName: 'jewellery Stock Inventory',
        debit: 0,
        credit: totalCost,
        referenceType: 'Order',
        referenceId: order.id,
        narration: `Inventory deduction for Online Order ${order.orderNumber}`,
        createdById: actor
      }
    );
  }

  await tx.accountingEntry.createMany({ data: rows });
};

module.exports = {
  DEFAULT_COA,
  ensureDefaultChartOfAccounts,
  createAccount,
  updateAccount,
  deleteAccount,
  assertPeriodUnlocked,
  upsertFiscalPeriod,
  listFiscalPeriods,
  createJournalVoucher,
  listJournalVouchers,
  reverseJournalVoucher,
  getTrialBalance,
  getGeneralLedger,
  getFinancialStatements,
  getAgingReport,
  importBankStatements,
  listBankStatements,
  reconcileBankEntry,
  deleteBankStatementEntry,
  getCashFlowStatement,
  getBranchProfitability,
  closeFiscalYear,
  postSimpleSaleAccounting,
  postOnlineOrderSaleAccounting
};
