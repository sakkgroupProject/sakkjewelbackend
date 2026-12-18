const paymentService = require('./payment.service');
const ApiResponse = require('../../utils/ApiResponse');
const ApiError = require('../../utils/ApiError');
const prisma = require('../../config/prisma');
const { parseDateRangeFilter } = require('../../utils/dateRange');
const { asyncHandler } = require('../../middlewares/error.middleware');
const { buildMinimalPdfBuffer, escapeCsvCell } = require('../../utils/documentExport');

const createPaymentOrder = asyncHandler(async (req, res) => {
  const { orderId } = req.body;
  const ownerId = req.user.role === 'user' ? req.user.id : null;
  const result = await paymentService.createPaymentOrder(orderId, req.tenantId, ownerId);
  ApiResponse.success(result, 'Payment order created').send(res);
});

const verifyPayment = asyncHandler(async (req, res) => {
  const order = await paymentService.verifyPayment(req.body, req.tenantId);
  ApiResponse.success(order, 'Payment verified successfully').send(res);
});

const refundPayment = asyncHandler(async (req, res) => {
  const { orderId } = req.params;
  const { amount, reason } = req.body || {};
  const result = await paymentService.handleRefund(orderId, req.tenantId, { amount, reason });
  ApiResponse.success(result, 'Refund processed successfully').send(res);
});

const markPaymentFailed = asyncHandler(async (req, res) => {
  const { orderId } = req.params;
  const ownerId = req.user.role === 'user' ? req.user.id : null;
  const order = await paymentService.markPaymentFailed(orderId, req.tenantId, ownerId);
  ApiResponse.success(order, 'Payment marked as failed').send(res);
});

const getMyPayments = asyncHandler(async (req, res) => {
  const payments = await prisma.order.findMany({
    where: { tenantId: req.tenantId, userId: req.user.id },
    select: {
      id: true,
      orderNumber: true,
      items: true,
      grandTotal: true,
      paymentStatus: true,
      paymentMethod: true,
      razorpayPaymentId: true,
      createdAt: true
    },
    orderBy: { createdAt: 'desc' }
  });

  ApiResponse.success(payments, 'User payments fetched').send(res);
});

const getAllPayments = asyncHandler(async (req, res) => {
  const { status, userId, startDate, endDate, search, sort } = req.query;
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
  const skip = (page - 1) * limit;

  const where = { tenantId: req.tenantId };
  if (req.branchId) where.storeId = req.branchId;
  if (req.query.source) where.source = req.query.source;
  if (status) where.paymentStatus = status.toLowerCase();
  if (userId) where.userId = userId;
  const dateFilter = parseDateRangeFilter(startDate, endDate);
  if (dateFilter) where.createdAt = dateFilter;
  if (search && String(search).trim()) {
    const q = String(search).trim();
    where.OR = [
      { orderNumber: { contains: q, mode: 'insensitive' } },
      { razorpayPaymentId: { contains: q, mode: 'insensitive' } },
      { user: { name: { contains: q, mode: 'insensitive' } } },
      { user: { phone: { contains: q, mode: 'insensitive' } } }
    ];
  }

  let orderBy = { createdAt: 'desc' };
  if (sort === 'oldest') orderBy = { createdAt: 'asc' };
  else if (sort === 'amount_high') orderBy = { grandTotal: 'desc' };
  else if (sort === 'amount_low') orderBy = { grandTotal: 'asc' };

  const [totalItems, payments] = await Promise.all([
    prisma.order.count({ where }),
    prisma.order.findMany({
      where,
      include: {
        user: { select: { name: true, email: true, phone: true } },
        items: { include: { product: { select: { name: true, price: true } } } }
      },
      orderBy,
      skip,
      take: limit
    })
  ]);

  ApiResponse.success({
    payments,
    pagination: {
      page,
      limit,
      totalItems,
      totalPages: Math.max(1, Math.ceil(totalItems / limit))
    }
  }, 'All payments fetched').send(res);
});

const getPaymentByOrderId = asyncHandler(async (req, res) => {
  const { orderId } = req.params;

  const order = await prisma.order.findFirst({
    where: { id: orderId, tenantId: req.tenantId },
    include: {
      user: { select: { name: true, email: true, phone: true } },
      items: { include: { product: { select: { name: true } } } }
    }
  });

  if (!order) throw ApiError.notFound('Order not found');

  ApiResponse.success(order, 'Payment details fetched').send(res);
});

const retryPayment = asyncHandler(async (req, res) => {
  const { orderId } = req.params;
  const where = { id: orderId, tenantId: req.tenantId };
  if (req.user.role === 'user') where.userId = req.user.id;
  const order = await prisma.order.findFirst({ where });
  if (!order) throw ApiError.notFound('Order not found');
  if (['completed', 'COMPLETED'].includes(order.paymentStatus)) {
    throw ApiError.badRequest('Payment already completed for this order');
  }
  const result = await paymentService.createPaymentOrder(order.id, req.tenantId);
  ApiResponse.success(result, 'Payment retry initiated').send(res);
});

const downloadPaymentReceipt = asyncHandler(async (req, res) => {
  const { orderId } = req.params;
  const where = { id: orderId, tenantId: req.tenantId };
  if (req.user.role === 'user') where.userId = req.user.id;
  const order = await prisma.order.findFirst({
    where,
    include: {
      user: { select: { name: true, email: true, phone: true } },
      items: { include: { product: { select: { name: true } } } }
    }
  });
  if (!order) throw ApiError.notFound('Order not found');

  const snap = order.businessSnapshot || {};
  const lines = [
    `Store: ${snap.displayName || snap.businessName || 'SAKK JEWEL ERP'}`,
    snap.address ? `Address: ${snap.address}` : '',
    snap.gstin ? `GSTIN: ${snap.gstin}` : '',
    `Order Number: ${order.orderNumber}`,
    `Date: ${new Date(order.createdAt).toISOString().split('T')[0]}`,
    `Customer: ${order.user?.name || 'Customer'} (${order.user?.phone || ''})`,
    `Payment Method: ${order.paymentMethod || 'N/A'} | Status: ${order.paymentStatus || 'pending'}`,
    order.razorpayPaymentId ? `Transaction Ref: ${order.razorpayPaymentId}` : '',
    '------------------------------------------------------------',
    ...(order.items || []).map(
      (i) => `${i.product?.name || i.productId} x${i.quantity}  INR ${Number(i.totalPrice || 0).toFixed(2)}`
    ),
    '------------------------------------------------------------',
    `Subtotal: INR ${Number(order.subTotal || 0).toFixed(2)}`,
    `GST Tax:  INR ${Number(order.taxTotal || 0).toFixed(2)}`,
    `Discount: INR ${Number(order.discountTotal || 0).toFixed(2)}`,
    `Grand Total: INR ${Number(order.grandTotal || 0).toFixed(2)}`
  ].filter(Boolean);

  const pdfBuffer = buildMinimalPdfBuffer(`Payment Receipt - ${order.orderNumber}`, lines);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="receipt-${order.orderNumber}.pdf"`);
  res.status(200).send(pdfBuffer);
});

const exportPayments = asyncHandler(async (req, res) => {
  const { status, dateRange, userId } = req.query;
  const where = { tenantId: req.tenantId };
  if (req.branchId) where.storeId = req.branchId;
  if (status && status !== 'all') where.paymentStatus = String(status).toLowerCase();
  if (userId) where.userId = userId;
  if (dateRange && dateRange !== 'all') {
    const now = new Date();
    const days = dateRange === '7d' ? 7 : dateRange === '30d' ? 30 : dateRange === '90d' ? 90 : 0;
    if (days > 0) {
      where.createdAt = { gte: new Date(now.getTime() - days * 24 * 60 * 60 * 1000) };
    }
  }

  const orders = await prisma.order.findMany({
    where,
    include: { user: { select: { name: true, email: true, phone: true } } },
    orderBy: { createdAt: 'desc' },
    take: 5000
  });

  const header = ['Order Number', 'Date', 'Customer', 'Phone', 'Email', 'Method', 'Status', 'Grand Total', 'Razorpay ID'];
  const rows = orders.map((o) =>
    [
      escapeCsvCell(o.orderNumber),
      escapeCsvCell(new Date(o.createdAt).toISOString()),
      escapeCsvCell(o.user?.name || ''),
      escapeCsvCell(o.user?.phone || ''),
      escapeCsvCell(o.user?.email || ''),
      escapeCsvCell(o.paymentMethod || ''),
      escapeCsvCell(o.paymentStatus || ''),
      escapeCsvCell(Number(o.grandTotal || 0).toFixed(2)),
      escapeCsvCell(o.razorpayPaymentId || '')
    ].join(',')
  );

  const csv = [header.join(','), ...rows].join('\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="payments-${new Date().toISOString().split('T')[0]}.csv"`);
  res.status(200).send(csv);
});

module.exports = {
  createPaymentOrder,
  verifyPayment,
  refundPayment,
  markPaymentFailed,
  getMyPayments,
  getAllPayments,
  getPaymentByOrderId,
  retryPayment,
  downloadPaymentReceipt,
  exportPayments
};
