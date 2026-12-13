const express = require('express');
const router = express.Router();
const branchController = require('./branch.controller');
const { authenticate } = require('../../middlewares/auth.middleware');
const { resolveTenantContext } = require('../../middlewares/tenantContext.middleware');
const {
  requireActiveSubscription,
  requireFeature,
  checkBranchQuota
} = require('../../middlewares/subscriptionGuard.middleware');
const { checkPermission } = require('../../middlewares/rbac.middleware');
const { PERMISSIONS } = require('../../utils/constants');

router.use(authenticate, resolveTenantContext);

// Inter-branch stock transfers
router.get('/transfers', requireActiveSubscription({ allowReadOnly: true }), branchController.getStockTransfers);
router.post(
  '/transfers',
  requireActiveSubscription(),
  requireFeature('stock_transfers'),
  checkPermission(PERMISSIONS.STOCK_TRANSFER),
  branchController.createStockTransfer
);
router.post(
  '/transfers/:id/dispatch',
  requireActiveSubscription(),
  requireFeature('stock_transfers'),
  checkPermission(PERMISSIONS.STOCK_TRANSFER),
  branchController.dispatchStockTransfer
);
router.post(
  '/transfers/:id/receive',
  requireActiveSubscription(),
  requireFeature('stock_transfers'),
  checkPermission(PERMISSIONS.STOCK_TRANSFER),
  branchController.receiveStockTransfer
);

// Showroom Counters & Shift Settlement (must come before /:branchId)
router.get('/counters', requireActiveSubscription({ allowReadOnly: true }), branchController.listCounters);
router.post('/counters', requireActiveSubscription(), checkPermission(PERMISSIONS.MANAGE_BRANCH_SETTINGS), branchController.createCounter);
router.get('/counters/sessions', requireActiveSubscription({ allowReadOnly: true }), branchController.listCounterSessions);
router.put('/counters/:id', requireActiveSubscription(), checkPermission(PERMISSIONS.MANAGE_BRANCH_SETTINGS), branchController.updateCounter);
router.delete('/counters/:id', requireActiveSubscription(), checkPermission(PERMISSIONS.MANAGE_BRANCH_SETTINGS), branchController.deleteCounter);
router.post('/counters/open', requireActiveSubscription(), checkPermission(PERMISSIONS.POS_BILLING), branchController.openCounterSession);
router.post('/counters/sessions/:id/close', requireActiveSubscription(), checkPermission(PERMISSIONS.POS_BILLING), branchController.closeCounterSession);
router.post('/counters/transfer-stock', requireActiveSubscription(), checkPermission(PERMISSIONS.POS_BILLING), branchController.moveCounterStock);

// Customer Metal Bank (24K Fine Gold Ledger)
router.get('/metal-accounts/:customerId', requireActiveSubscription({ allowReadOnly: true }), checkPermission(PERMISSIONS.CUSTOMER_VIEW), branchController.getCustomerMetalAccount);
router.post('/metal-accounts/deposit', requireActiveSubscription(), checkPermission(PERMISSIONS.POS_BILLING), branchController.depositCustomerMetal);
router.post('/metal-accounts/withdraw', requireActiveSubscription(), checkPermission(PERMISSIONS.POS_BILLING), branchController.withdrawCustomerMetal);

// Branches CRUD & Invoice Settings
router.get('/', branchController.getBranches);
router.post(
  '/',
  requireActiveSubscription(),
  checkPermission(PERMISSIONS.MANAGE_STORES),
  checkBranchQuota,
  branchController.createBranch
);
router.get('/:branchId', branchController.getBranch);
router.put(
  '/:branchId',
  requireActiveSubscription(),
  checkPermission(PERMISSIONS.MANAGE_STORES),
  branchController.updateBranch
);
router.patch(
  '/:branchId/close',
  requireActiveSubscription(),
  checkPermission(PERMISSIONS.MANAGE_STORES),
  branchController.closeBranch
);
router.delete(
  '/:branchId',
  requireActiveSubscription(),
  checkPermission(PERMISSIONS.MANAGE_STORES),
  branchController.closeBranch
);
router.get('/:branchId/invoice-settings', branchController.getInvoiceSettings);
router.put(
  '/:branchId/invoice-settings',
  requireActiveSubscription(),
  checkPermission(PERMISSIONS.MANAGE_BRANCH_SETTINGS),
  branchController.updateInvoiceSettings
);

module.exports = router;
