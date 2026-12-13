const express = require('express');
const router = express.Router();
const controller = require('./manufacturing.controller');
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
  requireActiveSubscription({ allowReadOnly: true }),
  checkAnyPermission([PERMISSIONS.MANUFACTURING_MANAGE, PERMISSIONS.STOCK_MANAGE, PERMISSIONS.VENDOR_MANAGE])
);

router.get('/designs', controller.listDesignMasters);
router.post('/designs', controller.createDesignMaster);
router.patch('/designs/:id', controller.updateDesignMaster);
router.delete('/designs/:id', controller.deleteDesignMaster);

router.get('/karigars', controller.listKarigars);
router.post('/karigars', controller.createKarigar);
router.get('/karigars/:id', controller.getKarigarById);
router.patch('/karigars/:id', controller.updateKarigar);
router.delete('/karigars/:id', controller.deleteKarigar);
router.post('/karigars/:karigarId/pay', controller.payKarigarLabour);

router.get('/orders', controller.listJobCards);
router.post('/orders', controller.createJobCard);
router.get('/orders/:id', controller.getJobCardById);
router.patch('/orders/:id', controller.updateJobCard);
router.delete('/orders/:id', controller.cancelJobCard);
router.post('/orders/:id/issue', controller.issueMaterials);
router.post('/orders/:id/stage', controller.advanceStage);
router.post('/orders/:id/transfer-karigar', controller.transferKarigar);
router.post('/orders/:id/operation-cost', controller.recordOperationCost);
router.get('/orders/:id/challan', controller.getJobWorkChallan);
router.post('/orders/:id/receive', controller.receiveFinishedGoods);

module.exports = router;
