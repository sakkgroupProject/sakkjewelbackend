const express = require('express');
const router = express.Router();
const accountingController = require('./accounting.controller');
const { authenticate } = require('../../middlewares/auth.middleware');
const { resolveTenantContext } = require('../../middlewares/tenantContext.middleware');
const { resolveBranchContext } = require('../../middlewares/branchAccess.middleware');
const { requireActiveSubscription, requireFeature } = require('../../middlewares/subscriptionGuard.middleware');
const { checkAnyPermission } = require('../../middlewares/rbac.middleware');
const { PERMISSIONS } = require('../../utils/constants');
const validate = require('../../middlewares/validate.middleware');
const erpVal = require('../../validations/erp.validation');

router.use(
  authenticate,
  resolveTenantContext,
  resolveBranchContext({ required: false }),
  requireActiveSubscription({ allowReadOnly: true }),
  requireFeature('accounting')
);

// --- DAILY CASHBOOK ROUTES ---
router.get('/cashbook/:shop_id', checkAnyPermission([PERMISSIONS.VIEW_FINANCIAL_REPORTS, PERMISSIONS.VIEW_STORE_REPORTS, PERMISSIONS.POS_VIEW_CASH_REPORTS]), accountingController.getCashbook);
router.post('/cashbook/close', checkAnyPermission([PERMISSIONS.VIEW_FINANCIAL_REPORTS, PERMISSIONS.POS_VIEW_CASH_REPORTS]), accountingController.closeDay);

// --- EXPENSE ROUTES ---
router.get('/expenses', checkAnyPermission([PERMISSIONS.VIEW_FINANCIAL_REPORTS, PERMISSIONS.POS_VIEW_CASH_REPORTS]), accountingController.listExpenses);
router.post('/expenses', checkAnyPermission([PERMISSIONS.VIEW_FINANCIAL_REPORTS, PERMISSIONS.POS_VIEW_CASH_REPORTS]), validate(erpVal.createExpense), accountingController.createExpense);
router.patch('/expenses/:id', checkAnyPermission([PERMISSIONS.VIEW_FINANCIAL_REPORTS, PERMISSIONS.POS_VIEW_CASH_REPORTS]), accountingController.updateExpense);
router.delete('/expenses/:id', checkAnyPermission([PERMISSIONS.VIEW_FINANCIAL_REPORTS]), accountingController.deleteExpense);
router.get('/expenses/analytics', checkAnyPermission([PERMISSIONS.VIEW_FINANCIAL_REPORTS, PERMISSIONS.POS_VIEW_CASH_REPORTS]), accountingController.getExpenseAnalytics);

// --- LEDGER ROUTES ---
router.get('/ledger/customer/:customerId', checkAnyPermission([PERMISSIONS.VIEW_FINANCIAL_REPORTS, PERMISSIONS.CUSTOMER_VIEW]), accountingController.getCustomerStatement);
router.get('/ledger/vendor/:vendorId', checkAnyPermission([PERMISSIONS.VIEW_FINANCIAL_REPORTS, PERMISSIONS.VENDOR_MANAGE]), accountingController.getVendorStatement);
router.post('/ledger/payment', checkAnyPermission([PERMISSIONS.VIEW_FINANCIAL_REPORTS, PERMISSIONS.POS_BILLING, PERMISSIONS.VENDOR_MANAGE]), validate(erpVal.recordLedgerPayment), accountingController.recordPayment);

// --- CHART OF ACCOUNTS, VOUCHERS, STATEMENTS, AGING & PERIOD LOCKS ---
router.get('/coa', checkAnyPermission([PERMISSIONS.VIEW_FINANCIAL_REPORTS, PERMISSIONS.VIEW_GLOBAL_REPORTS]), accountingController.getChartOfAccounts);
router.post('/coa', checkAnyPermission([PERMISSIONS.VIEW_FINANCIAL_REPORTS]), validate(erpVal.createCoaAccount), accountingController.createAccount);
router.patch('/coa/:id', checkAnyPermission([PERMISSIONS.VIEW_FINANCIAL_REPORTS]), accountingController.updateAccount);
router.delete('/coa/:id', checkAnyPermission([PERMISSIONS.VIEW_FINANCIAL_REPORTS]), accountingController.deleteAccount);
router.get('/vouchers', checkAnyPermission([PERMISSIONS.VIEW_FINANCIAL_REPORTS, PERMISSIONS.VIEW_GLOBAL_REPORTS]), accountingController.listJournalVouchers);
router.post('/vouchers', checkAnyPermission([PERMISSIONS.VIEW_FINANCIAL_REPORTS]), validate(erpVal.createJournalVoucher), accountingController.createJournalVoucher);
router.post('/vouchers/:id/reverse', checkAnyPermission([PERMISSIONS.VIEW_FINANCIAL_REPORTS]), accountingController.reverseJournalVoucher);
router.get('/trial-balance', checkAnyPermission([PERMISSIONS.VIEW_FINANCIAL_REPORTS, PERMISSIONS.VIEW_GLOBAL_REPORTS]), accountingController.getTrialBalance);
router.get('/general-ledger', checkAnyPermission([PERMISSIONS.VIEW_FINANCIAL_REPORTS, PERMISSIONS.VIEW_GLOBAL_REPORTS]), accountingController.getGeneralLedger);
router.get('/statements', checkAnyPermission([PERMISSIONS.VIEW_FINANCIAL_REPORTS, PERMISSIONS.VIEW_PROFIT_REPORTS]), accountingController.getFinancialStatements);
router.get('/aging', checkAnyPermission([PERMISSIONS.VIEW_FINANCIAL_REPORTS, PERMISSIONS.CUSTOMER_VIEW, PERMISSIONS.VENDOR_MANAGE]), accountingController.getAging);
router.get('/periods', checkAnyPermission([PERMISSIONS.VIEW_FINANCIAL_REPORTS, PERMISSIONS.ACCOUNTING_PERIOD_LOCK]), accountingController.listFiscalPeriods);
router.post('/periods', checkAnyPermission([PERMISSIONS.ACCOUNTING_PERIOD_LOCK, PERMISSIONS.CONFIGURE_GLOBAL_SETTINGS]), validate(erpVal.closeFiscalPeriod), accountingController.upsertFiscalPeriod);
router.post('/fiscal-year/close', checkAnyPermission([PERMISSIONS.ACCOUNTING_PERIOD_LOCK, PERMISSIONS.CONFIGURE_GLOBAL_SETTINGS]), accountingController.closeFiscalYear);

// --- BANK RECONCILIATION, CASH FLOW & BRANCH COST-CENTRE P&L ---
router.get('/bank-reconciliation', checkAnyPermission([PERMISSIONS.VIEW_FINANCIAL_REPORTS, PERMISSIONS.VIEW_GLOBAL_REPORTS]), accountingController.listBankStatements);
router.post('/bank-reconciliation/import', checkAnyPermission([PERMISSIONS.VIEW_FINANCIAL_REPORTS]), accountingController.importBankStatements);
router.patch('/bank-reconciliation/:id/match', checkAnyPermission([PERMISSIONS.VIEW_FINANCIAL_REPORTS]), accountingController.reconcileBankEntry);
router.delete('/bank-reconciliation/:id', checkAnyPermission([PERMISSIONS.VIEW_FINANCIAL_REPORTS]), accountingController.deleteBankStatementEntry);
router.get('/cash-flow', checkAnyPermission([PERMISSIONS.VIEW_FINANCIAL_REPORTS, PERMISSIONS.VIEW_PROFIT_REPORTS]), accountingController.getCashFlowStatement);
router.get('/branch-profitability', checkAnyPermission([PERMISSIONS.VIEW_FINANCIAL_REPORTS, PERMISSIONS.VIEW_GLOBAL_REPORTS, PERMISSIONS.VIEW_PROFIT_REPORTS]), accountingController.getBranchProfitability);

// --- TDS / TCS STATUTORY REGISTER, PETTY CASH IMPREST & INVENTORY-TO-GL RECONCILIATION ---
router.get('/tds-tcs', checkAnyPermission([PERMISSIONS.VIEW_FINANCIAL_REPORTS, PERMISSIONS.VIEW_GLOBAL_REPORTS]), accountingController.listTaxWithholdings);
router.post('/tds-tcs', checkAnyPermission([PERMISSIONS.VIEW_FINANCIAL_REPORTS]), validate(erpVal.recordTaxWithholding), accountingController.recordTaxWithholding);
router.post('/tds-tcs/:id/remit', checkAnyPermission([PERMISSIONS.VIEW_FINANCIAL_REPORTS]), accountingController.remitTaxChallan);
router.post('/petty-cash', checkAnyPermission([PERMISSIONS.VIEW_FINANCIAL_REPORTS, PERMISSIONS.POS_VIEW_CASH_REPORTS]), validate(erpVal.recordPettyCash), accountingController.recordPettyCash);
router.get('/inventory-gl-reconciliation', checkAnyPermission([PERMISSIONS.VIEW_FINANCIAL_REPORTS, PERMISSIONS.STOCK_AUDIT]), accountingController.verifyInventoryToGlReconciliation);

module.exports = router;
