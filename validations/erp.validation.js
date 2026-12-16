const Joi = require('joi');

const nonEmptyStr = Joi.string().trim().min(1);
const nonNegNum = Joi.number().min(0);
const posNum = Joi.number().greater(0);

// ── POS Order Validations ──────────────────────────────────────────────────
const createPosOrder = {
  body: Joi.object({
    items: Joi.array().min(1).items(
      Joi.object({
        productId: nonEmptyStr.optional(),
        product: nonEmptyStr.optional(),
        id: nonEmptyStr.optional(),
        sku: nonEmptyStr.optional(),
        huid: nonEmptyStr.optional(),
        quantity: Joi.number().integer().min(1).default(1)
      }).or('productId', 'product', 'id', 'sku', 'huid').unknown(true)
    ).required(),
    payments: Joi.array().items(
      Joi.object({
        method: nonEmptyStr.required(),
        amount: nonNegNum.required()
      }).unknown(true)
    ).optional(),
    discount: nonNegNum.optional(),
    discountTotal: nonNegNum.optional()
  }).unknown(true)
};

const calculatePosCart = {
  body: Joi.object({
    items: Joi.array().min(1).items(
      Joi.object({
        productId: nonEmptyStr.optional(),
        product: nonEmptyStr.optional(),
        id: nonEmptyStr.optional(),
        sku: nonEmptyStr.optional(),
        huid: nonEmptyStr.optional(),
        quantity: Joi.number().integer().min(1).default(1)
      }).or('productId', 'product', 'id', 'sku', 'huid').unknown(true)
    ).required(),
    discount: nonNegNum.optional()
  }).unknown(true)
};

const updatePosOrder = {
  params: Joi.object({ id: nonEmptyStr.required() }).unknown(true),
  body: Joi.object({
    items: Joi.array().min(1).required(),
    payments: Joi.array().optional()
  }).unknown(true)
};

const cancelPosOrder = {
  params: Joi.object({ id: nonEmptyStr.required() }).unknown(true),
  body: Joi.object({
    reason: Joi.string().trim().allow('', null).optional()
  }).unknown(true)
};

const processPosReturn = {
  params: Joi.object({ id: nonEmptyStr.required() }).unknown(true),
  body: Joi.object({
    items: Joi.array().min(1).required(),
    refundMethod: Joi.string().trim().optional()
  }).unknown(true)
};

const releaseReturnQC = {
  params: Joi.object({ returnId: nonEmptyStr.required() }).unknown(true),
  body: Joi.object({
    qcStatus: Joi.string().valid('RESTOCK', 'MELT', 'DAMAGED', 'passed', 'rejected', 'restock', 'restocked', 'melt', 'melted', 'damaged').optional(),
    outcome: Joi.string().valid('RESTOCK', 'MELT', 'DAMAGED', 'passed', 'rejected', 'restock', 'restocked', 'melt', 'melted', 'damaged').optional()
  }).or('qcStatus', 'outcome').unknown(true)
};

const createShowroomMemo = {
  body: Joi.object({
    customerId: nonEmptyStr.required(),
    memoType: Joi.string().valid('APPROVAL', 'LAYAWAY', 'approval', 'layaway').optional(),
    items: Joi.array().min(1).required()
  }).unknown(true)
};

const issueGiftVoucher = {
  body: Joi.object({
    amount: posNum.required(),
    recipientName: Joi.string().trim().allow('', null).optional()
  }).unknown(true)
};

// ── Accounting Validations ──────────────────────────────────────────────────
const createExpense = {
  body: Joi.object({
    amount: posNum.required(),
    category: nonEmptyStr.required(),
    paymentMethod: Joi.string().trim().optional(),
    description: Joi.string().trim().allow('', null).optional()
  }).unknown(true)
};

const recordLedgerPayment = {
  body: Joi.object({
    amount: posNum.required(),
    type: Joi.string().valid('credit', 'debit', 'payment', 'receipt').optional(),
    paymentMethod: Joi.string().trim().optional()
  }).unknown(true)
};

const createCoaAccount = {
  body: Joi.object({
    code: nonEmptyStr.required(),
    name: nonEmptyStr.required(),
    type: Joi.string().valid('ASSET', 'LIABILITY', 'EQUITY', 'REVENUE', 'EXPENSE', 'asset', 'liability', 'equity', 'revenue', 'expense').required()
  }).unknown(true)
};

const createJournalVoucher = {
  body: Joi.object({
    lines: Joi.array().min(2).items(
      Joi.object({
        accountCode: nonEmptyStr.required(),
        debit: nonNegNum.default(0),
        credit: nonNegNum.default(0)
      }).unknown(true)
    ).required()
  }).unknown(true)
};

const closeFiscalPeriod = {
  body: Joi.object({
    name: nonEmptyStr.optional(),
    startDate: Joi.date().required(),
    endDate: Joi.date().required(),
    isLocked: Joi.boolean().optional()
  }).unknown(true)
};

const recordTaxWithholding = {
  body: Joi.object({
    taxType: Joi.string().valid('TDS', 'TCS').required(),
    section: nonEmptyStr.required(),
    grossAmount: posNum.required(),
    ratePercent: nonNegNum.max(100).optional()
  }).unknown(true)
};

const recordPettyCash = {
  body: Joi.object({
    amount: posNum.required(),
    action: Joi.string().valid('REPLENISH', 'SPEND', 'replenish', 'spend').required()
  }).unknown(true)
};

// ── Procurement & Wholesale Validations ─────────────────────────────────────
const createVendor = {
  body: Joi.object({
    name: nonEmptyStr.required(),
    phone: Joi.string().trim().allow('', null).optional(),
    email: Joi.string().email({ tlds: { allow: false } }).allow('', null).optional()
  }).unknown(true)
};

const createPO = {
  body: Joi.object({
    vendorId: nonEmptyStr.required(),
    items: Joi.array().min(1).required()
  }).unknown(true)
};

const receivePO = {
  params: Joi.object({ id: nonEmptyStr.required() }).unknown(true),
  body: Joi.object({
    items: Joi.array().optional()
  }).unknown(true)
};

const createStoneParcel = {
  body: Joi.object({
    lotNumber: nonEmptyStr.required(),
    stoneType: nonEmptyStr.optional(),
    totalCarats: posNum.optional(),
    weightCarats: posNum.optional()
  }).unknown(true)
};

const recordRawMetalPurchase = {
  body: Joi.object({
    metalType: nonEmptyStr.required(),
    purity: nonEmptyStr.required(),
    grams: posNum.optional(),
    weightGrams: posNum.optional(),
    ratePerGram: nonNegNum.optional()
  }).unknown(true)
};

const createMetalContract = {
  body: Joi.object({
    dealerId: nonEmptyStr.required(),
    totalGrams: posNum.required()
  }).unknown(true)
};

const createGoldMetalLoan = {
  body: Joi.object({
    dealerId: nonEmptyStr.required(),
    principalGrams: posNum.required()
  }).unknown(true)
};

// ── Manufacturing Validations ───────────────────────────────────────────────
const createDesignMaster = {
  body: Joi.object({
    designCode: nonEmptyStr.required(),
    name: nonEmptyStr.required()
  }).unknown(true)
};

const createKarigar = {
  body: Joi.object({
    name: nonEmptyStr.required(),
    phone: Joi.string().trim().allow('', null).optional()
  }).unknown(true)
};

const payKarigarLabour = {
  params: Joi.object({ karigarId: nonEmptyStr.required() }).unknown(true),
  body: Joi.object({
    amount: posNum.required(),
    paymentMethod: Joi.string().trim().optional()
  }).unknown(true)
};

const createJobCard = {
  body: Joi.object({
    karigarId: nonEmptyStr.required(),
    expectedGrossWeight: posNum.optional()
  }).unknown(true)
};

const issueJobMaterials = {
  params: Joi.object({ id: nonEmptyStr.required() }).unknown(true),
  body: Joi.object({
    grams: posNum.required()
  }).unknown(true)
};

const receiveJobGoods = {
  params: Joi.object({ id: nonEmptyStr.required() }).unknown(true),
  body: Joi.object({
    netGrams: posNum.optional(),
    finishedWeightGrams: posNum.optional()
  }).unknown(true)
};

// ── User / CRM Validations ──────────────────────────────────────────────────
const createQuickCustomer = {
  body: Joi.object({
    name: nonEmptyStr.required(),
    phone: nonEmptyStr.required()
  }).unknown(true)
};

const createAppointment = {
  body: Joi.object({
    customerId: nonEmptyStr.optional(),
    appointmentDate: Joi.date().optional(),
    scheduledAt: Joi.date().optional()
  }).unknown(true)
};

module.exports = {
  createPosOrder,
  calculatePosCart,
  updatePosOrder,
  cancelPosOrder,
  processPosReturn,
  releaseReturnQC,
  createShowroomMemo,
  issueGiftVoucher,
  createExpense,
  recordLedgerPayment,
  createCoaAccount,
  createJournalVoucher,
  closeFiscalPeriod,
  recordTaxWithholding,
  recordPettyCash,
  createVendor,
  createPO,
  receivePO,
  createStoneParcel,
  recordRawMetalPurchase,
  createMetalContract,
  createGoldMetalLoan,
  createDesignMaster,
  createKarigar,
  payKarigarLabour,
  createJobCard,
  issueJobMaterials,
  receiveJobGoods,
  createQuickCustomer,
  createAppointment
};
