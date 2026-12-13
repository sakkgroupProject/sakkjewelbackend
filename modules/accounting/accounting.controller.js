const prisma = require('../../config/prisma');
const cashbookService = require('./cashbook.service');
const expenseService = require('./expense.service');
const ledgerService = require('./customer-ledger.service');
const vendorLedgerService = require('./vendor-ledger.service');
const accountingService = require('./accounting.service');
const taxComplianceService = require('./tax-compliance.service');
const { asyncHandler } = require('../../middlewares/error.middleware');
const ApiResponse = require('../../utils/ApiResponse');

const getCashbook = asyncHandler(async (req, res) => {
  const date = req.query.date || new Date();
  const branchIdentifier = req.branchId || req.params.shop_id;
  const cashbook = await cashbookService.getCashbookByDate(branchIdentifier, date, req.tenantId);

  if (!cashbook) {
    return ApiResponse.success({ message: 'No entry found for this date' }).send(res);
  }

  ApiResponse.success(cashbook).send(res);
});

const closeDay = asyncHandler(async (req, res) => {
  const { shop_id, date } = req.body;
  const branchIdentifier = req.branchId || shop_id;
  const result = await cashbookService.closeDay(branchIdentifier, date, req.user.id, req.tenantId);
  ApiResponse.success(result, 'Day closed successfully').send(res);
});

const createExpense = asyncHandler(async (req, res) => {
  const result = await expenseService.createExpense(
    { ...req.body, tenantId: req.tenantId, storeId: req.branchId || req.body.storeId || req.body.shop_id },
    req.user.id
  );
  ApiResponse.created(result, 'Expense recorded successfully').send(res);
});

const listExpenses = asyncHandler(async (req, res) => {
  const result = await expenseService.listExpenses(req.tenantId, {
    storeId: req.branchId || req.query.storeId || req.query.shop_id || null,
    category: req.query.category,
    startDate: req.query.startDate,
    endDate: req.query.endDate,
    page: req.query.page,
    limit: req.query.limit
  });
  ApiResponse.paginated(result.items, result.page, result.limit, result.total, 'Expenses fetched').send(res);
});

const updateExpense = asyncHandler(async (req, res) => {
  const result = await expenseService.updateExpense(req.tenantId, req.params.id, req.body || {}, req.user.id);
  ApiResponse.success(result, 'Expense updated').send(res);
});

const deleteExpense = asyncHandler(async (req, res) => {
  const result = await expenseService.deleteExpense(req.tenantId, req.params.id, req.user.id);
  ApiResponse.success(result, 'Expense deleted and ledger reversed').send(res);
});

const getExpenseAnalytics = asyncHandler(async (req, res) => {
  const { shop_id, startDate, endDate } = req.query;
  const branchIdentifier = req.branchId || shop_id;
  const result = await expenseService.getExpenseAnalytics(branchIdentifier, startDate, endDate, req.tenantId);
  ApiResponse.success(result).send(res);
});

const getCustomerStatement = asyncHandler(async (req, res) => {
  const result = await ledgerService.getCustomerStatement(req.params.customerId, req.query, req.tenantId);
  ApiResponse.success(result).send(res);
});

const getVendorStatement = asyncHandler(async (req, res) => {
  const result = await vendorLedgerService.getVendorStatement(req.params.vendorId, req.query, req.tenantId);
  ApiResponse.success(result).send(res);
});

const recordPayment = asyncHandler(async (req, res) => {
  if (req.body?.vendorId) {
    const result = await vendorLedgerService.recordVendorPayment({
      tenantId: req.tenantId,
      storeId: req.branchId || req.body.storeId || null,
      vendorId: req.body.vendorId,
      amount: req.body.amount,
      paymentMethod: req.body.paymentMethod || 'cash',
      utrNumber: req.body.utrNumber || null,
      isAdvance: Boolean(req.body.isAdvance),
      notes: req.body.notes,
      performedBy: req.user.id
    });
    return ApiResponse.success(result, 'Vendor payment recorded in ledger').send(res);
  }

  const amt = Number(req.body.amount || 0);
  const storeId = req.branchId || req.body.storeId || null;
  const method = String(req.body.paymentMethod || 'cash').toLowerCase();
  const txType = req.body.transactionType || 'payment';
  const entryType = req.body.type || 'credit';

  const result = await prisma.$transaction(async (tx) => {
    const ledgerRow = await ledgerService.recordTransactionPrisma({
      ...req.body,
      tenantId: req.tenantId,
      storeId,
      type: entryType,
      transactionType: txType,
      performedBy: req.user.id
    }, tx);

    if (amt > 0 && txType === 'payment' && entryType === 'credit') {
      if (storeId && cashbookService.updateCashbookOnEventPrisma) {
        const cashMode = method === 'cash' ? 'cash' : 'upi';
        await cashbookService.updateCashbookOnEventPrisma(storeId, amt, cashMode, 'sale', tx);
      }
      if (tx.accountingEntry) {
        const assetCode = method === 'cash' ? '1001_CASH' : '1002_BANK';
        const assetName = method === 'cash' ? 'Branch Cash in Hand' : 'Branch Bank Account';
        await tx.accountingEntry.createMany({
          data: [
            {
              tenantId: req.tenantId,
              storeId,
              voucherType: 'RECEIPT',
              voucherNumber: `UDHAR-${Date.now().toString().slice(-6)}`,
              accountCode: assetCode,
              accountName: assetName,
              debit: amt,
              credit: 0,
              referenceType: 'CustomerLedger',
              referenceId: ledgerRow?.ledgerEntry?.id || req.body.customerId,
              narration: `Customer Udhar receipt (${method})`,
              createdById: req.user.id
            },
            {
              tenantId: req.tenantId,
              storeId,
              voucherType: 'RECEIPT',
              voucherNumber: `UDHAR-${Date.now().toString().slice(-6)}`,
              accountCode: '1200_AR',
              accountName: 'Accounts Receivable (Udhar)',
              debit: 0,
              credit: amt,
              referenceType: 'CustomerLedger',
              referenceId: ledgerRow?.ledgerEntry?.id || req.body.customerId,
              narration: `Customer Udhar settled (${req.body.notes || method})`,
              createdById: req.user.id
            }
          ]
        });
      }
    }
    return ledgerRow;
  });
  ApiResponse.success(result, 'Payment recorded in ledger').send(res);
});

const getChartOfAccounts = asyncHandler(async (req, res) => {
  const accounts = await accountingService.ensureDefaultChartOfAccounts(req.tenantId);
  ApiResponse.success(accounts, 'Chart of accounts fetched').send(res);
});

const createAccount = asyncHandler(async (req, res) => {
  const account = await accountingService.createAccount(req.tenantId, req.body);
  ApiResponse.created(account, 'Account created').send(res);
});

const updateAccount = asyncHandler(async (req, res) => {
  const account = await accountingService.updateAccount(req.tenantId, req.params.id, req.body || {});
  ApiResponse.success(account, 'Account updated').send(res);
});

const deleteAccount = asyncHandler(async (req, res) => {
  const result = await accountingService.deleteAccount(req.tenantId, req.params.id);
  ApiResponse.success(result, 'Account deleted').send(res);
});

const listJournalVouchers = asyncHandler(async (req, res) => {
  const result = await accountingService.listJournalVouchers(req.tenantId, {
    storeId: req.branchId || req.query.storeId || null,
    voucherType: req.query.voucherType,
    page: req.query.page,
    limit: req.query.limit
  });
  ApiResponse.paginated(result.items, result.page, result.limit, result.total, 'Journal vouchers fetched').send(res);
});

const reverseJournalVoucher = asyncHandler(async (req, res) => {
  const voucher = await accountingService.reverseJournalVoucher(
    req.tenantId,
    req.params.id,
    req.body?.reason || 'Manual reversal',
    req.user.id
  );
  ApiResponse.created(voucher, 'Journal voucher reversed').send(res);
});

const createJournalVoucher = asyncHandler(async (req, res) => {
  const voucher = await accountingService.createJournalVoucher(
    req.tenantId,
    req.branchId || req.body.storeId || null,
    req.body,
    req.user.id
  );
  ApiResponse.created(voucher, 'Journal voucher recorded').send(res);
});

const getTrialBalance = asyncHandler(async (req, res) => {
  const result = await accountingService.getTrialBalance(
    req.tenantId,
    req.branchId || req.query.storeId || null,
    req.query.startDate,
    req.query.endDate
  );
  ApiResponse.success(result, 'Trial balance computed').send(res);
});

const getGeneralLedger = asyncHandler(async (req, res) => {
  const result = await accountingService.getGeneralLedger(
    req.tenantId,
    req.query.accountCode,
    req.branchId || req.query.storeId || null,
    req.query.startDate,
    req.query.endDate
  );
  ApiResponse.success(result, 'General ledger fetched').send(res);
});

const getFinancialStatements = asyncHandler(async (req, res) => {
  const result = await accountingService.getFinancialStatements(
    req.tenantId,
    req.branchId || req.query.storeId || null,
    req.query.startDate,
    req.query.endDate
  );
  ApiResponse.success(result, 'Financial statements generated').send(res);
});

const getAging = asyncHandler(async (req, res) => {
  const result = await accountingService.getAgingReport(req.tenantId, req.query.type || 'receivables');
  ApiResponse.success(result, 'Aging report generated').send(res);
});

const listFiscalPeriods = asyncHandler(async (req, res) => {
  const result = await accountingService.listFiscalPeriods(req.tenantId);
  ApiResponse.success(result).send(res);
});

const upsertFiscalPeriod = asyncHandler(async (req, res) => {
  const result = await accountingService.upsertFiscalPeriod(req.tenantId, req.body, req.user.id);
  ApiResponse.success(result, 'Fiscal period updated').send(res);
});

const importBankStatements = asyncHandler(async (req, res) => {
  const result = await accountingService.importBankStatements(
    req.tenantId,
    req.branchId || req.body?.storeId || null,
    req.body?.entries || req.body
  );
  ApiResponse.created(result, 'Bank statement entries imported').send(res);
});

const listBankStatements = asyncHandler(async (req, res) => {
  const result = await accountingService.listBankStatements(req.tenantId, req.branchId || req.query.storeId || null);
  ApiResponse.success(result, 'Bank statements fetched').send(res);
});

const reconcileBankEntry = asyncHandler(async (req, res) => {
  const result = await accountingService.reconcileBankEntry(
    req.tenantId,
    req.params.id,
    req.body?.matchedEntryId || null
  );
  ApiResponse.success(result, 'Bank statement entry reconciled').send(res);
});

const deleteBankStatementEntry = asyncHandler(async (req, res) => {
  const result = await accountingService.deleteBankStatementEntry(req.tenantId, req.params.id);
  ApiResponse.success(result, 'Bank statement entry deleted').send(res);
});

const getCashFlowStatement = asyncHandler(async (req, res) => {
  const result = await accountingService.getCashFlowStatement(
    req.tenantId,
    req.branchId || req.query.storeId || null,
    req.query.startDate,
    req.query.endDate
  );
  ApiResponse.success(result, 'Cash flow statement generated').send(res);
});

const getBranchProfitability = asyncHandler(async (req, res) => {
  const result = await accountingService.getBranchProfitability(
    req.tenantId,
    req.query.startDate,
    req.query.endDate
  );
  ApiResponse.success(result, 'Branch profitability cost-centre report fetched').send(res);
});

const closeFiscalYear = asyncHandler(async (req, res) => {
  const result = await accountingService.closeFiscalYear(req.tenantId, req.body || {}, req.user.id);
  ApiResponse.success(result, 'Fiscal year closed and net profit carried to Capital').send(res);
});

const listTaxWithholdings = asyncHandler(async (req, res) => {
  const result = await taxComplianceService.listTaxWithholdings(req.tenantId, req.query.taxType || null);
  ApiResponse.success(result, 'TDS / TCS register fetched').send(res);
});

const recordTaxWithholding = asyncHandler(async (req, res) => {
  const result = await taxComplianceService.recordTaxWithholding(
    req.tenantId,
    req.branchId || req.body.storeId || null,
    req.body,
    req.user.id
  );
  ApiResponse.created(result, 'TDS / TCS statutory entry posted').send(res);
});

const remitTaxChallan = asyncHandler(async (req, res) => {
  const result = await taxComplianceService.remitTaxChallan(req.tenantId, req.params.id, req.body, req.user.id);
  ApiResponse.success(result, 'Tax challan remitted and GL settled').send(res);
});

const recordPettyCash = asyncHandler(async (req, res) => {
  const result = await taxComplianceService.recordPettyCash(
    req.tenantId,
    req.branchId || req.body.storeId,
    req.body,
    req.user.id
  );
  ApiResponse.created(result, 'Petty cash entry recorded').send(res);
});

const verifyInventoryToGlReconciliation = asyncHandler(async (req, res) => {
  const result = await taxComplianceService.verifyInventoryToGlReconciliation(
    req.tenantId,
    req.branchId || req.query.storeId || null
  );
  ApiResponse.success(result, 'Inventory-to-GL reconciliation checked').send(res);
});

module.exports = {
  getCashbook,
  closeDay,
  createExpense,
  listExpenses,
  updateExpense,
  deleteExpense,
  getExpenseAnalytics,
  getCustomerStatement,
  getVendorStatement,
  recordPayment,
  getChartOfAccounts,
  createAccount,
  updateAccount,
  deleteAccount,
  createJournalVoucher,
  listJournalVouchers,
  reverseJournalVoucher,
  getTrialBalance,
  getGeneralLedger,
  getFinancialStatements,
  getAging,
  listFiscalPeriods,
  upsertFiscalPeriod,
  importBankStatements,
  listBankStatements,
  reconcileBankEntry,
  deleteBankStatementEntry,
  getCashFlowStatement,
  getBranchProfitability,
  closeFiscalYear,
  listTaxWithholdings,
  recordTaxWithholding,
  remitTaxChallan,
  recordPettyCash,
  verifyInventoryToGlReconciliation
};
