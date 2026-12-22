const poService = require('./purchase-order.service');
const procurementExtrasService = require('./procurement-extras.service');
const wholesaleContractsService = require('./wholesale-contracts.service');
const ApiResponse = require('../../utils/ApiResponse');
const { asyncHandler } = require('../../middlewares/error.middleware');

const createPO = asyncHandler(async (req, res) => {
  const po = await poService.createPurchaseOrder(
    { ...req.body, tenantId: req.tenantId, storeId: req.branchId || req.body.storeId || null, shopCode: req.shopCode },
    req.user.id
  );
  ApiResponse.created(po, 'Purchase Order created (Draft)').send(res);
});

const getAllPOs = asyncHandler(async (req, res) => {
  const pos = await poService.getPurchaseOrders(req.query, req.tenantId, req.branchId);
  if (pos && pos.items) {
    return ApiResponse.paginated(pos.items, pos.page, req.query.limit || 10, pos.total, 'Purchase orders fetched').send(res);
  }
  ApiResponse.success(pos, 'Purchase orders fetched').send(res);
});

const getPOById = asyncHandler(async (req, res) => {
  const po = await poService.getPurchaseOrderById(req.params.id, req.tenantId);
  ApiResponse.success(po, 'PO details fetched').send(res);
});

const updatePO = asyncHandler(async (req, res) => {
  const po = await poService.updatePurchaseOrder(req.params.id, req.body, req.tenantId, req.user);
  ApiResponse.success(po, 'PO updated successfully').send(res);
});

const receivePO = asyncHandler(async (req, res) => {
  const itemDetails = req.body?.itemDetails || req.body?.items || req.body || {};
  const holdForQc = Boolean(req.body?.holdForQc || itemDetails?.holdForQc);
  const po = await poService.receivePurchaseOrder(req.params.id, itemDetails, req.user.id, req.tenantId, {
    holdForQc,
    qcNotes: req.body?.qcNotes
  });
  ApiResponse.success(po, holdForQc ? 'PO stock received into Purchase QC Quarantine Hold.' : 'PO stock intake processed. Inventory & Vendor Ledger updated.').send(res);
});

const processPOQC = asyncHandler(async (req, res) => {
  const result = await poService.processPurchaseOrderQC(req.params.id, req.body || {}, req.user.id, req.tenantId);
  ApiResponse.success(result, `Purchase Order QC updated to ${req.body?.qcStatus || 'passed'}`).send(res);
});

const returnPO = asyncHandler(async (req, res) => {
  const ret = await poService.createPurchaseReturn(req.params.id, req.body, req.user.id, req.tenantId);
  ApiResponse.created(ret, 'Purchase Return & Vendor Debit Note created').send(res);
});

const getPurchaseReturns = asyncHandler(async (req, res) => {
  const returns = await poService.listPurchaseReturns(req.tenantId, req.query);
  ApiResponse.success(returns, 'Purchase returns fetched').send(res);
});

const downloadPO = asyncHandler(async (req, res) => {
  const po = await poService.getPurchaseOrderById(req.params.id, req.tenantId);
  const pdfBuffer = await poService.generatePOPDF(po);

  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': `attachment; filename="PO-${po.poNumber}.pdf"`,
    'Content-Length': pdfBuffer.length,
    'Cache-Control': 'no-store'
  });

  res.send(pdfBuffer);
});

const deletePO = asyncHandler(async (req, res) => {
  await poService.deletePurchaseOrder(req.params.id, req.tenantId);
  ApiResponse.success(null, 'Purchase Order deleted successfully').send(res);
});

const createStoneParcel = asyncHandler(async (req, res) => {
  const parcel = await procurementExtrasService.createStoneParcel(
    req.tenantId,
    { ...req.body, storeId: req.branchId || req.body.storeId || null },
    req.user.id
  );
  ApiResponse.created(parcel, 'Loose stone parcel created').send(res);
});

const listStoneParcels = asyncHandler(async (req, res) => {
  const parcels = await procurementExtrasService.listStoneParcels(req.tenantId);
  ApiResponse.success(parcels, 'Loose stone parcels fetched').send(res);
});

const consumeStoneParcel = asyncHandler(async (req, res) => {
  const parcel = await procurementExtrasService.consumeStoneParcel(
    req.tenantId,
    req.params.id,
    req.body.caratsUsed
  );
  ApiResponse.success(parcel, 'Stone parcel carats deducted').send(res);
});

const updateStoneParcel = asyncHandler(async (req, res) => {
  const parcel = await procurementExtrasService.updateStoneParcel(req.tenantId, req.params.id, req.body || {});
  ApiResponse.success(parcel, 'Stone parcel updated').send(res);
});

const deleteStoneParcel = asyncHandler(async (req, res) => {
  const result = await procurementExtrasService.deleteStoneParcel(req.tenantId, req.params.id);
  ApiResponse.success(result, 'Stone parcel deleted').send(res);
});

const reconcileStoneParcels = asyncHandler(async (req, res) => {
  const report = await procurementExtrasService.reconcileStoneParcels(
    req.tenantId,
    req.query.storeId || req.branchId || null
  );
  ApiResponse.success(report, 'Stone parcel reconciliation fetched').send(res);
});

const recordRawMetalPurchase = asyncHandler(async (req, res) => {
  const stock = await procurementExtrasService.recordRawMetalPurchase(
    req.tenantId,
    req.branchId || req.body.storeId || null,
    req.body,
    req.user.id
  );
  ApiResponse.created(stock, 'Raw metal stock recorded with weighted avg cost').send(res);
});

const listRawMetalStock = asyncHandler(async (req, res) => {
  const rows = await procurementExtrasService.listRawMetalStock(
    req.tenantId,
    req.branchId || req.query.storeId || null
  );
  ApiResponse.success(rows, 'Raw metal stock fetched').send(res);
});

const adjustRawMetalStock = asyncHandler(async (req, res) => {
  const stock = await procurementExtrasService.adjustRawMetalStock(
    req.tenantId,
    req.params.id,
    req.body || {},
    req.user.id
  );
  ApiResponse.success(stock, 'Raw metal stock adjusted').send(res);
});

const recordVendorCreditNote = asyncHandler(async (req, res) => {
  const entry = await procurementExtrasService.recordVendorCreditNote(
    req.tenantId,
    req.branchId || req.body.storeId || null,
    req.params.vendorId,
    req.body,
    req.user.id
  );
  ApiResponse.created(entry, 'Vendor credit note recorded').send(res);
});

const settleVendorAdvance = asyncHandler(async (req, res) => {
  const entry = await procurementExtrasService.settleVendorAdvance(
    req.tenantId,
    req.branchId || req.body.storeId || null,
    req.params.vendorId,
    req.body.amount,
    req.user.id
  );
  ApiResponse.success(entry, 'Vendor advance settled against payable').send(res);
});

const listWholesaleDealers = asyncHandler(async (req, res) => {
  const result = await wholesaleContractsService.listWholesaleDealers(req.tenantId);
  ApiResponse.success(result, 'Wholesale dealers fetched').send(res);
});

const createWholesaleDealer = asyncHandler(async (req, res) => {
  const result = await wholesaleContractsService.createWholesaleDealer(req.tenantId, req.body);
  ApiResponse.created(result, 'Wholesale dealer created').send(res);
});

const updateWholesaleDealer = asyncHandler(async (req, res) => {
  const result = await wholesaleContractsService.updateWholesaleDealer(req.tenantId, req.params.id, req.body || {});
  ApiResponse.success(result, 'Wholesale dealer updated').send(res);
});

const listMetalContracts = asyncHandler(async (req, res) => {
  const result = await wholesaleContractsService.listMetalContracts(
    req.tenantId,
    req.branchId || req.query.storeId || null,
    req.query.status || null
  );
  ApiResponse.success(result, 'Metal contracts fetched').send(res);
});

const createMetalContract = asyncHandler(async (req, res) => {
  const result = await wholesaleContractsService.createMetalContract(
    req.tenantId,
    req.branchId || req.body.storeId || null,
    req.body,
    req.user.id
  );
  ApiResponse.created(result, 'Metal contract booked').send(res);
});

const fixContractRate = asyncHandler(async (req, res) => {
  const result = await wholesaleContractsService.fixContractRate(req.tenantId, req.params.id, req.body, req.user.id);
  ApiResponse.success(result, 'Contract rate fixed cleanly').send(res);
});

const settleMetalContract = asyncHandler(async (req, res) => {
  const result = await wholesaleContractsService.settleMetalContract(req.tenantId, req.params.id, req.body, req.user.id);
  ApiResponse.success(result, 'Metal contract settlement posted').send(res);
});

const listGoldMetalLoans = asyncHandler(async (req, res) => {
  const result = await wholesaleContractsService.listGoldMetalLoans(req.tenantId, req.branchId || req.query.storeId || null);
  ApiResponse.success(result, 'Gold metal loans fetched').send(res);
});

const createGoldMetalLoan = asyncHandler(async (req, res) => {
  const result = await wholesaleContractsService.createGoldMetalLoan(
    req.tenantId,
    req.branchId || req.body.storeId || null,
    req.body,
    req.user.id
  );
  ApiResponse.created(result, 'Gold metal loan drawdown recorded').send(res);
});

const repayGoldMetalLoan = asyncHandler(async (req, res) => {
  const result = await wholesaleContractsService.repayGoldMetalLoan(req.tenantId, req.params.id, req.body, req.user.id);
  ApiResponse.success(result, 'Gold metal loan repayment posted').send(res);
});

module.exports = {
  createPO,
  getAllPOs,
  getPOById,
  updatePO,
  receivePO,
  processPOQC,
  returnPO,
  getPurchaseReturns,
  downloadPO,
  deletePO,
  createStoneParcel,
  listStoneParcels,
  updateStoneParcel,
  deleteStoneParcel,
  consumeStoneParcel,
  reconcileStoneParcels,
  recordRawMetalPurchase,
  listRawMetalStock,
  adjustRawMetalStock,
  recordVendorCreditNote,
  settleVendorAdvance,
  listWholesaleDealers,
  createWholesaleDealer,
  updateWholesaleDealer,
  listMetalContracts,
  createMetalContract,
  fixContractRate,
  settleMetalContract,
  listGoldMetalLoans,
  createGoldMetalLoan,
  repayGoldMetalLoan
};
