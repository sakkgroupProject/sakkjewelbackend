const express = require('express');
const router = express.Router();
const invoiceController = require('./invoice.controller');
const { authenticate } = require('../../middlewares/auth.middleware');
const { resolveTenantContext } = require('../../middlewares/tenantContext.middleware');
const { resolveBranchContext } = require('../../middlewares/branchAccess.middleware');
const { requireActiveSubscription } = require('../../middlewares/subscriptionGuard.middleware');
const { checkAnyPermission, checkPermission } = require('../../middlewares/rbac.middleware');
const { PERMISSIONS } = require('../../utils/constants');

router.use(authenticate, resolveTenantContext, resolveBranchContext({ required: false }), requireActiveSubscription({ allowReadOnly: true }));

router.post(
  '/order/:orderId/generate',
  checkAnyPermission([PERMISSIONS.ORDER_VIEW_ALL, PERMISSIONS.ORDER_VIEW_STORE, PERMISSIONS.POS_BILLING, PERMISSIONS.BILLING_CREATE]),
  invoiceController.generateInvoice
);
router.get(
  '/order/:orderId',
  checkAnyPermission([PERMISSIONS.ORDER_VIEW_ALL, PERMISSIONS.ORDER_VIEW_STORE, PERMISSIONS.POS_BILLING]),
  invoiceController.getInvoiceByOrder
);
router.get(
  '/:invoiceId/download',
  checkAnyPermission([PERMISSIONS.ORDER_VIEW_ALL, PERMISSIONS.ORDER_VIEW_STORE, PERMISSIONS.POS_BILLING]),
  invoiceController.downloadInvoice
);
router.get(
  '/:invoiceId/einvoice-json',
  checkAnyPermission([PERMISSIONS.ORDER_VIEW_ALL, PERMISSIONS.GSTR_EXPORT, PERMISSIONS.VIEW_FINANCIAL_REPORTS]),
  invoiceController.getEInvoicePayload
);
router.get(
  '/',
  checkAnyPermission([PERMISSIONS.ORDER_VIEW_ALL, PERMISSIONS.ORDER_VIEW_STORE]),
  invoiceController.getAllInvoices
);
router.get(
  '/:invoiceId',
  checkAnyPermission([PERMISSIONS.ORDER_VIEW_ALL, PERMISSIONS.ORDER_VIEW_STORE, PERMISSIONS.POS_BILLING]),
  invoiceController.getInvoice
);
router.delete(
  '/:invoiceId',
  checkPermission(PERMISSIONS.ORDER_CANCEL),
  invoiceController.deleteInvoice
);

module.exports = router;
