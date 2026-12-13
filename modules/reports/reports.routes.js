const express = require('express');
const router = express.Router();
const reportsController = require('./reports.controller');
const { authenticate } = require('../../middlewares/auth.middleware');
const { resolveTenantContext } = require('../../middlewares/tenantContext.middleware');
const { resolveBranchContext } = require('../../middlewares/branchAccess.middleware');
const { requireActiveSubscription } = require('../../middlewares/subscriptionGuard.middleware');
const { checkAnyPermission } = require('../../middlewares/rbac.middleware');
const { PERMISSIONS } = require('../../utils/constants');

router.use(
  authenticate,
  resolveTenantContext,
  resolveBranchContext({ required: false }),
  requireActiveSubscription({ allowReadOnly: true })
);

router.get(
  '/gst',
  checkAnyPermission([PERMISSIONS.VIEW_STORE_REPORTS, PERMISSIONS.VIEW_GLOBAL_REPORTS, PERMISSIONS.VIEW_FINANCIAL_REPORTS, PERMISSIONS.REPORTS_BRANCH_VIEW]),
  reportsController.getGSTSummary
);
router.get(
  '/stock-valuation',
  checkAnyPermission([PERMISSIONS.VIEW_STORE_REPORTS, PERMISSIONS.VIEW_GLOBAL_REPORTS, PERMISSIONS.VIEW_FINANCIAL_REPORTS, PERMISSIONS.REPORTS_BRANCH_VIEW]),
  reportsController.getStockValuation
);
router.get(
  '/gstr-1',
  checkAnyPermission([PERMISSIONS.GSTR_EXPORT, PERMISSIONS.VIEW_FINANCIAL_REPORTS, PERMISSIONS.VIEW_GLOBAL_REPORTS]),
  reportsController.getGSTR1
);
router.get(
  '/gstr-3b',
  checkAnyPermission([PERMISSIONS.GSTR_EXPORT, PERMISSIONS.VIEW_FINANCIAL_REPORTS, PERMISSIONS.VIEW_GLOBAL_REPORTS]),
  reportsController.getGSTR3B
);
router.get(
  '/stock-aging',
  checkAnyPermission([PERMISSIONS.STOCK_MANAGE, PERMISSIONS.VIEW_STORE_REPORTS, PERMISSIONS.VIEW_GLOBAL_REPORTS]),
  reportsController.getStockAging
);
router.get(
  '/customer-statement/:customerId',
  checkAnyPermission([PERMISSIONS.CUSTOMER_VIEW, PERMISSIONS.VIEW_FINANCIAL_REPORTS]),
  reportsController.getCustomerGoldStatement
);
router.get(
  '/customer-dues',
  checkAnyPermission([PERMISSIONS.VIEW_STORE_REPORTS, PERMISSIONS.VIEW_GLOBAL_REPORTS, PERMISSIONS.VIEW_FINANCIAL_REPORTS, PERMISSIONS.CUSTOMER_VIEW]),
  reportsController.getCustomerDues
);
router.get(
  '/commissions',
  checkAnyPermission([PERMISSIONS.VIEW_STORE_REPORTS, PERMISSIONS.VIEW_GLOBAL_REPORTS, PERMISSIONS.VIEW_FINANCIAL_REPORTS, PERMISSIONS.VIEW_PROFIT_REPORTS]),
  reportsController.getCommissions
);
router.get(
  '/dual-gold-reconciliation',
  checkAnyPermission([PERMISSIONS.STOCK_MANAGE, PERMISSIONS.STOCK_AUDIT, PERMISSIONS.VIEW_FINANCIAL_REPORTS, PERMISSIONS.VIEW_GLOBAL_REPORTS]),
  reportsController.getDualInventoryReconciliation
);
router.get(
  '/bi-insights',
  checkAnyPermission([PERMISSIONS.VIEW_STORE_REPORTS, PERMISSIONS.VIEW_GLOBAL_REPORTS, PERMISSIONS.VIEW_FINANCIAL_REPORTS, PERMISSIONS.VIEW_PROFIT_REPORTS]),
  reportsController.getBiInsights
);

module.exports = router;
