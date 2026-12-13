const invoiceService = require('./invoice.service');
const ApiResponse = require('../../utils/ApiResponse');
const ApiError = require('../../utils/ApiError');
const { asyncHandler } = require('../../middlewares/error.middleware');
const prisma = require('../../config/prisma');

const generateInvoice = asyncHandler(async (req, res) => {
  const { orderId } = req.params;
  const result = await invoiceService.generateInvoice(orderId, req.user.id, req.tenantId, req.branchId, req.body?.templateFormat);
  ApiResponse.success(result.invoice, result.message).send(res);
});

const downloadInvoice = asyncHandler(async (req, res) => {
  const { invoiceId } = req.params;
  const fileInfo = await invoiceService.downloadInvoice(invoiceId, req.tenantId, req.query.format);

  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': `attachment; filename="${fileInfo.fileName}"`,
    'Content-Length': fileInfo.buffer.length
  });

  res.send(fileInfo.buffer);
});

const getInvoice = asyncHandler(async (req, res) => {
  const { invoiceId } = req.params;
  const invoice = await prisma.invoice.findFirst({
    where: { id: invoiceId, tenantId: req.tenantId },
    include: {
      store: { include: { invoiceSettings: true } },
      order: { include: { user: { select: { id: true, name: true, email: true, phone: true } } } },
      posOrder: { include: { customer: { select: { id: true, name: true, email: true, phone: true } } } }
    }
  });

  if (!invoice) throw ApiError.notFound('Invoice not found');

  const isStaff = req.user.role !== 'user';
  const ownerUserId = invoice.order?.userId || invoice.posOrder?.customerId;
  if (!isStaff && ownerUserId !== req.user.id) {
    throw ApiError.forbidden('You are not authorized to view this invoice');
  }
  ApiResponse.success(invoice, 'Invoice fetched successfully').send(res);
});

const getAllInvoices = asyncHandler(async (req, res) => {
  const filters = {
    tenantId: req.tenantId,
    ...(req.branchId && !req.membership?.canAccessAllBranches ? { storeId: req.branchId } : {}),
    ...(req.query.storeId ? { storeId: req.query.storeId } : {})
  };
  const options = {
    page: req.query.page || 1,
    limit: req.query.limit || 10
  };

  const result = await invoiceService.getAllInvoices(filters, options);
  ApiResponse.paginated(result.invoices, result.page, result.limit, result.total).send(res);
});

const getInvoiceByOrder = asyncHandler(async (req, res) => {
  const { orderId } = req.params;
  const invoice = await prisma.invoice.findFirst({
    where: {
      tenantId: req.tenantId,
      OR: [{ orderId }, { posOrderId: orderId }]
    },
    include: {
      store: { include: { invoiceSettings: true } },
      order: { include: { user: { select: { id: true, name: true, email: true, phone: true, addresses: true } } } },
      posOrder: { include: { customer: { select: { id: true, name: true, email: true, phone: true, addresses: true } } } }
    }
  });

  if (!invoice) throw ApiError.notFound('Invoice not found');

  const isStaff = req.user.role !== 'user';
  const invoiceUserId = invoice.order?.userId || invoice.posOrder?.customerId;
  if (!isStaff && invoiceUserId !== req.user.id) {
    throw ApiError.forbidden('You are not authorized to view this invoice');
  }
  ApiResponse.success(invoice, 'Invoice fetched successfully').send(res);
});

const deleteInvoice = asyncHandler(async (req, res) => {
  await invoiceService.deleteInvoice(req.params.invoiceId, req.tenantId);
  ApiResponse.success(null, 'Invoice deleted successfully').send(res);
});

const getEInvoicePayload = asyncHandler(async (req, res) => {
  const payload = await invoiceService.generateEInvoicePayload(req.params.invoiceId, req.tenantId);
  ApiResponse.success(payload, 'GSTN e-Invoice v1.1 JSON payload generated').send(res);
});

module.exports = {
  generateInvoice,
  downloadInvoice,
  getInvoice,
  getInvoiceByOrder,
  getAllInvoices,
  deleteInvoice,
  getEInvoicePayload
};
