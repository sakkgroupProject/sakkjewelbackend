const manufacturingService = require('./manufacturing.service');
const ApiResponse = require('../../utils/ApiResponse');
const { asyncHandler } = require('../../middlewares/error.middleware');

const createKarigar = asyncHandler(async (req, res) => {
  const result = await manufacturingService.createKarigar(req.tenantId, req.body);
  ApiResponse.created(result, 'Karigar created').send(res);
});

const listKarigars = asyncHandler(async (req, res) => {
  const result = await manufacturingService.listKarigars(req.tenantId);
  ApiResponse.success(result).send(res);
});

const getKarigarById = asyncHandler(async (req, res) => {
  const result = await manufacturingService.getKarigarById(req.tenantId, req.params.id);
  ApiResponse.success(result).send(res);
});

const updateKarigar = asyncHandler(async (req, res) => {
  const result = await manufacturingService.updateKarigar(req.tenantId, req.params.id, req.body || {});
  ApiResponse.success(result, 'Karigar updated').send(res);
});

const deleteKarigar = asyncHandler(async (req, res) => {
  const result = await manufacturingService.deleteKarigar(req.tenantId, req.params.id);
  ApiResponse.success(result, 'Karigar deactivated').send(res);
});

const createJobCard = asyncHandler(async (req, res) => {
  const result = await manufacturingService.createJobCard(
    req.tenantId,
    req.branchId || req.body.storeId,
    req.body,
    req.user.id
  );
  ApiResponse.created(result, 'Manufacturing job card created').send(res);
});

const listJobCards = asyncHandler(async (req, res) => {
  const result = await manufacturingService.listJobCards(
    req.tenantId,
    req.branchId || req.query.storeId || null,
    req.query.status || null
  );
  ApiResponse.success(result).send(res);
});

const getJobCardById = asyncHandler(async (req, res) => {
  const result = await manufacturingService.getJobCardById(req.tenantId, req.params.id);
  ApiResponse.success(result).send(res);
});

const updateJobCard = asyncHandler(async (req, res) => {
  const result = await manufacturingService.updateJobCard(req.tenantId, req.params.id, req.body || {});
  ApiResponse.success(result, 'Manufacturing job card updated').send(res);
});

const cancelJobCard = asyncHandler(async (req, res) => {
  const result = await manufacturingService.cancelJobCard(
    req.tenantId,
    req.params.id,
    req.body?.reason || 'Cancelled by manager',
    req.user.id
  );
  ApiResponse.success(result, 'Manufacturing job card cancelled and metal returned').send(res);
});

const issueMaterials = asyncHandler(async (req, res) => {
  const result = await manufacturingService.issueMaterials(req.tenantId, req.params.id, req.body, req.user.id);
  ApiResponse.success(result, 'Materials issued to Karigar').send(res);
});

const advanceStage = asyncHandler(async (req, res) => {
  const result = await manufacturingService.advanceManufacturingStage(req.tenantId, req.params.id, req.body || {}, req.user.id);
  ApiResponse.success(result, `Job card moved to ${result.currentStage} stage`).send(res);
});

const receiveFinishedGoods = asyncHandler(async (req, res) => {
  const result = await manufacturingService.receiveFinishedGoods(req.tenantId, req.params.id, req.body, req.user.id);
  ApiResponse.success(result, 'Finished jewellery received and wastage reconciled').send(res);
});

const payKarigarLabour = asyncHandler(async (req, res) => {
  const result = await manufacturingService.payKarigarLabour(
    req.tenantId,
    req.branchId || req.body.storeId || null,
    req.params.karigarId,
    req.body,
    req.user.id
  );
  ApiResponse.success(result, 'Karigar labour payout recorded').send(res);
});

const createDesignMaster = asyncHandler(async (req, res) => {
  const result = await manufacturingService.createDesignMaster(req.tenantId, req.body);
  ApiResponse.created(result, 'Design master & BOM created').send(res);
});

const listDesignMasters = asyncHandler(async (req, res) => {
  const result = await manufacturingService.listDesignMasters(req.tenantId);
  ApiResponse.success(result).send(res);
});

const updateDesignMaster = asyncHandler(async (req, res) => {
  const result = await manufacturingService.updateDesignMaster(req.tenantId, req.params.id, req.body || {});
  ApiResponse.success(result, 'Design master updated').send(res);
});

const deleteDesignMaster = asyncHandler(async (req, res) => {
  const result = await manufacturingService.deleteDesignMaster(req.tenantId, req.params.id);
  ApiResponse.success(result, 'Design master archived').send(res);
});

const transferKarigar = asyncHandler(async (req, res) => {
  const result = await manufacturingService.transferJobCardKarigar(req.tenantId, req.params.id, req.body || {}, req.user.id);
  ApiResponse.success(result, 'Job card transferred between Karigars').send(res);
});

const recordOperationCost = asyncHandler(async (req, res) => {
  const result = await manufacturingService.recordOperationCost(req.tenantId, req.params.id, req.body || {}, req.user.id);
  ApiResponse.success(result, 'Operation labour cost recorded').send(res);
});

const getJobWorkChallan = asyncHandler(async (req, res) => {
  const result = await manufacturingService.getJobWorkChallan(req.tenantId, req.params.id);
  ApiResponse.success(result, 'Job-work delivery challan fetched').send(res);
});

module.exports = {
  createDesignMaster,
  listDesignMasters,
  updateDesignMaster,
  deleteDesignMaster,
  createKarigar,
  listKarigars,
  getKarigarById,
  updateKarigar,
  deleteKarigar,
  createJobCard,
  listJobCards,
  getJobCardById,
  updateJobCard,
  cancelJobCard,
  issueMaterials,
  advanceStage,
  transferKarigar,
  recordOperationCost,
  getJobWorkChallan,
  receiveFinishedGoods,
  payKarigarLabour
};
