const express = require('express');
const router = express.Router();
const vendorController = require('./vendor.controller');
const poController = require('./purchase-order.controller');
const { authenticate } = require('../../middlewares/auth.middleware');
const { resolveTenantContext } = require('../../middlewares/tenantContext.middleware');
const { resolveBranchContext } = require('../../middlewares/branchAccess.middleware');
const { requireActiveSubscription, requireFeature } = require('../../middlewares/subscriptionGuard.middleware');
const { checkPermission } = require('../../middlewares/rbac.middleware');
const { PERMISSIONS } = require('../../utils/constants');
const validate = require('../../middlewares/validate.middleware');
const erpVal = require('../../validations/erp.validation');

router.use(
  authenticate,
  resolveTenantContext,
  resolveBranchContext({ required: false }),
  requireActiveSubscription({ allowReadOnly: true }),
  requireFeature('procurement')
);

// Vendor Management
router.get('/vendors', checkPermission(PERMISSIONS.VENDOR_MANAGE), vendorController.getAllVendors);
router.post('/vendors', checkPermission(PERMISSIONS.VENDOR_MANAGE), validate(erpVal.createVendor), vendorController.createVendor);
router.get('/vendors/:id', checkPermission(PERMISSIONS.VENDOR_MANAGE), vendorController.getVendorById);
router.patch('/vendors/:id', checkPermission(PERMISSIONS.VENDOR_MANAGE), vendorController.updateVendor);
router.delete('/vendors/:id', checkPermission(PERMISSIONS.VENDOR_MANAGE), vendorController.deleteVendor);

// Purchase Order Management
router.get('/purchase-orders', checkPermission(PERMISSIONS.PURCHASE_ORDER_VIEW), poController.getAllPOs);
router.post('/purchase-orders', checkPermission(PERMISSIONS.PURCHASE_ORDER_CREATE), validate(erpVal.createPO), poController.createPO);
router.get('/purchase-orders/:id', checkPermission(PERMISSIONS.PURCHASE_ORDER_VIEW), poController.getPOById);
router.patch('/purchase-orders/:id', checkPermission(PERMISSIONS.PURCHASE_ORDER_CREATE), poController.updatePO);
router.delete('/purchase-orders/:id', checkPermission(PERMISSIONS.PURCHASE_ORDER_CREATE), poController.deletePO);
router.post('/purchase-orders/:id/receive', checkPermission(PERMISSIONS.PURCHASE_ORDER_RECEIVE), validate(erpVal.receivePO), poController.receivePO);
router.post('/purchase-orders/:id/qc', checkPermission(PERMISSIONS.PURCHASE_ORDER_RECEIVE), poController.processPOQC);
router.post('/purchase-orders/:id/return', checkPermission(PERMISSIONS.PURCHASE_RETURN), poController.returnPO);
router.get('/purchase-returns', checkPermission(PERMISSIONS.PURCHASE_ORDER_VIEW), poController.getPurchaseReturns);
router.get('/purchase-orders/:id/download', checkPermission(PERMISSIONS.PURCHASE_ORDER_VIEW), poController.downloadPO);

// Loose Stone Parcels, Raw Bullion/Metal Intake & Vendor Credit Notes / Advance Settlement
router.get('/stone-parcels/reconciliation', checkPermission(PERMISSIONS.PURCHASE_ORDER_VIEW), poController.reconcileStoneParcels);
router.get('/stone-parcels', checkPermission(PERMISSIONS.PURCHASE_ORDER_VIEW), poController.listStoneParcels);
router.post('/stone-parcels', checkPermission(PERMISSIONS.PURCHASE_ORDER_CREATE), validate(erpVal.createStoneParcel), poController.createStoneParcel);
router.patch('/stone-parcels/:id', checkPermission(PERMISSIONS.PURCHASE_ORDER_CREATE), poController.updateStoneParcel);
router.delete('/stone-parcels/:id', checkPermission(PERMISSIONS.PURCHASE_ORDER_CREATE), poController.deleteStoneParcel);
router.post('/stone-parcels/:id/consume', checkPermission(PERMISSIONS.PURCHASE_ORDER_CREATE), poController.consumeStoneParcel);
router.get('/raw-metal', checkPermission(PERMISSIONS.PURCHASE_ORDER_VIEW), poController.listRawMetalStock);
router.post('/raw-metal', checkPermission(PERMISSIONS.PURCHASE_ORDER_CREATE), validate(erpVal.recordRawMetalPurchase), poController.recordRawMetalPurchase);
router.patch('/raw-metal/:id', checkPermission(PERMISSIONS.PURCHASE_ORDER_CREATE), poController.adjustRawMetalStock);
router.post('/vendors/:vendorId/credit-note', checkPermission(PERMISSIONS.VENDOR_MANAGE), poController.recordVendorCreditNote);
router.post('/vendors/:vendorId/settle-advance', checkPermission(PERMISSIONS.VENDOR_MANAGE), poController.settleVendorAdvance);

// Wholesale B2B Dealers & Fixed / Unfixed Rate Metal Contracts
router.get('/wholesale/dealers', checkPermission(PERMISSIONS.PURCHASE_ORDER_VIEW), poController.listWholesaleDealers);
router.post('/wholesale/dealers', checkPermission(PERMISSIONS.VENDOR_MANAGE), poController.createWholesaleDealer);
router.patch('/wholesale/dealers/:id', checkPermission(PERMISSIONS.VENDOR_MANAGE), poController.updateWholesaleDealer);
router.get('/wholesale/contracts', checkPermission(PERMISSIONS.PURCHASE_ORDER_VIEW), poController.listMetalContracts);
router.post('/wholesale/contracts', checkPermission(PERMISSIONS.PURCHASE_ORDER_CREATE), validate(erpVal.createMetalContract), poController.createMetalContract);
router.post('/wholesale/contracts/:id/fix-rate', checkPermission(PERMISSIONS.PURCHASE_ORDER_CREATE), poController.fixContractRate);
router.post('/wholesale/contracts/:id/settle', checkPermission(PERMISSIONS.PURCHASE_ORDER_CREATE), poController.settleMetalContract);
router.get('/wholesale/gml', checkPermission(PERMISSIONS.PURCHASE_ORDER_VIEW), poController.listGoldMetalLoans);
router.post('/wholesale/gml', checkPermission(PERMISSIONS.PURCHASE_ORDER_CREATE), validate(erpVal.createGoldMetalLoan), poController.createGoldMetalLoan);
router.post('/wholesale/gml/:id/repay', checkPermission(PERMISSIONS.PURCHASE_ORDER_CREATE), poController.repayGoldMetalLoan);

module.exports = router;
