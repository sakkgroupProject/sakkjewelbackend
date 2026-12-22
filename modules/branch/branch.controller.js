const branchService = require('./branch.service');
const counterMetalService = require('./counter-metal.service');
const ApiResponse = require('../../utils/ApiResponse');
const { asyncHandler } = require('../../middlewares/error.middleware');

const getBranches = asyncHandler(async (req, res) => {
  const branches = await branchService.listAuthorizedBranches(req.tenantId, req.membership);
  ApiResponse.success(branches, 'Authorized branches fetched').send(res);
});

const createBranch = asyncHandler(async (req, res) => {
  const branch = await branchService.createBranch(req.tenantId, req.body, req.user.id);
  ApiResponse.created(branch, 'Branch created with invoice settings').send(res);
});

const getBranch = asyncHandler(async (req, res) => {
  const branch = await branchService.getBranchById(req.tenantId, req.params.branchId);
  ApiResponse.success(branch, 'Branch fetched').send(res);
});

const updateBranch = asyncHandler(async (req, res) => {
  const branch = await branchService.updateBranch(req.tenantId, req.params.branchId, req.body);
  ApiResponse.success(branch, 'Branch updated').send(res);
});

const getInvoiceSettings = asyncHandler(async (req, res) => {
  const settings = await branchService.getBranchInvoiceSettings(req.tenantId, req.params.branchId);
  ApiResponse.success(settings, 'Branch invoice settings fetched').send(res);
});

const updateInvoiceSettings = asyncHandler(async (req, res) => {
  const settings = await branchService.updateBranchInvoiceSettings(
    req.tenantId,
    req.params.branchId,
    req.body
  );
  ApiResponse.success(settings, 'Branch invoice settings updated').send(res);
});

const closeBranch = asyncHandler(async (req, res) => {
  const branch = await branchService.closeBranch(req.tenantId, req.params.branchId, req.user.id);
  ApiResponse.success(branch, 'Branch closed (historical records preserved)').send(res);
});

const getStockTransfers = asyncHandler(async (req, res) => {
  const transfers = await branchService.listStockTransfers(req.tenantId, req.query);
  ApiResponse.success(transfers, 'Stock transfers fetched').send(res);
});

const createStockTransfer = asyncHandler(async (req, res) => {
  const transfer = await branchService.createStockTransfer(req.tenantId, req.body, req.user.id);
  ApiResponse.created(transfer, 'Stock transfer requested').send(res);
});

const dispatchStockTransfer = asyncHandler(async (req, res) => {
  const transfer = await branchService.dispatchStockTransfer(req.tenantId, req.params.id, req.user.id);
  ApiResponse.success(transfer, 'Stock transfer dispatched').send(res);
});

const receiveStockTransfer = asyncHandler(async (req, res) => {
  const transfer = await branchService.receiveStockTransfer(req.tenantId, req.params.id, req.user.id, {
    actorBranchId: req.branchId || req.user.homeBranchId || null,
    actorRole: req.user.role || req.tenantMembership?.roleCode || ''
  });
  ApiResponse.success(transfer, 'Stock transfer received').send(res);
});

// --- SHOWROOM COUNTERS & SHIFT SETTLEMENT ---
const listCounters = asyncHandler(async (req, res) => {
  const storeId = req.query.storeId || req.branchId || null;
  const counters = await counterMetalService.listCounters(req.tenantId, storeId);
  ApiResponse.success(counters, 'Showroom counters fetched').send(res);
});

const createCounter = asyncHandler(async (req, res) => {
  const storeId = req.body.storeId || req.branchId;
  const counter = await counterMetalService.createCounter(req.tenantId, storeId, req.body);
  ApiResponse.created(counter, 'Showroom counter created').send(res);
});

const updateCounter = asyncHandler(async (req, res) => {
  const counter = await counterMetalService.updateCounter(req.tenantId, req.params.id, req.body || {});
  ApiResponse.success(counter, 'Showroom counter updated').send(res);
});

const deleteCounter = asyncHandler(async (req, res) => {
  const result = await counterMetalService.deleteCounter(req.tenantId, req.params.id);
  ApiResponse.success(result, 'Showroom counter deleted').send(res);
});

const listCounterSessions = asyncHandler(async (req, res) => {
  const sessions = await counterMetalService.listCounterSessions(
    req.tenantId,
    req.query.storeId || req.branchId || null,
    req.query.status || null
  );
  ApiResponse.success(sessions, 'Counter sessions fetched').send(res);
});

const openCounterSession = asyncHandler(async (req, res) => {
  const storeId = req.body.storeId || req.branchId;
  const session = await counterMetalService.openCounterSession(
    req.tenantId,
    storeId,
    req.body.counterId,
    req.body.staffId || req.user.id,
    req.body.openingCash
  );
  ApiResponse.created(session, 'Counter shift opened').send(res);
});

const closeCounterSession = asyncHandler(async (req, res) => {
  const session = await counterMetalService.closeCounterSession(req.tenantId, req.params.id, req.body || {});
  ApiResponse.success(session, 'Counter shift closed & settled').send(res);
});

const moveCounterStock = asyncHandler(async (req, res) => {
  const storeId = req.body.storeId || req.branchId;
  const result = await counterMetalService.assignOrMoveCounterStock(req.tenantId, storeId, req.body, req.user.id);
  ApiResponse.success(result, 'Stock assigned/moved to showroom counter').send(res);
});

// --- CUSTOMER METAL BANK (FINE GOLD ACCOUNTS) ---
const getCustomerMetalAccount = asyncHandler(async (req, res) => {
  const accounts = await counterMetalService.getCustomerMetalAccount(req.tenantId, req.params.customerId);
  ApiResponse.success(accounts, 'Customer metal bank account fetched').send(res);
});

const depositCustomerMetal = asyncHandler(async (req, res) => {
  const account = await counterMetalService.depositCustomerMetal(req.tenantId, req.body, req.user.id);
  ApiResponse.created(account, 'Metal deposited into customer gold bank').send(res);
});

const withdrawCustomerMetal = asyncHandler(async (req, res) => {
  const account = await counterMetalService.withdrawCustomerMetal(req.tenantId, req.body, req.user.id);
  ApiResponse.success(account, 'Metal withdrawn from customer gold bank').send(res);
});

module.exports = {
  getBranches,
  createBranch,
  getBranch,
  updateBranch,
  getInvoiceSettings,
  updateInvoiceSettings,
  closeBranch,
  getStockTransfers,
  createStockTransfer,
  dispatchStockTransfer,
  receiveStockTransfer,
  listCounters,
  createCounter,
  updateCounter,
  deleteCounter,
  listCounterSessions,
  openCounterSession,
  closeCounterSession,
  moveCounterStock,
  getCustomerMetalAccount,
  depositCustomerMetal,
  withdrawCustomerMetal
};
