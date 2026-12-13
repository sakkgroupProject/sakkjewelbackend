const { sendEmail } = require('../../jobs/email.job');
const { generateOrderConfirmationEmail } = require('../../utils/emailTemplates');
const prisma = require('../../config/prisma');
const loyaltyService = require('../user/loyalty.service');
const inventoryService = require('../product/inventory.service');
const ApiError = require('../../utils/ApiError');
const logger = require('../../utils/logger');
const { nextBranchDocumentNumber, buildBusinessSnapshot, resolveBranchIdForTenant } = require('../../utils/businessSnapshot');
const { enqueueOrderProcessing } = require('./order.queue');
const { notifyOrderStatus } = require('../../jobs/orderStatus.job');
const { buildMinimalPdfBuffer, buildZipBuffer } = require('../../utils/documentExport');

const resolveOrderBranchId = async (tx, tenantId, storeId) =>
  resolveBranchIdForTenant({ tx, tenantId, storeId });

const createOrder = async (userId, orderData, explicitTenantId = null, explicitStoreId = null) => {
  const createdOrder = await prisma.$transaction(async (tx) => {
    if (!orderData.items || orderData.items.length === 0) {
      throw ApiError.badRequest('Order items are required');
    }

    const customer = await tx.user.findUnique({ where: { id: userId } });
    if (!customer) throw ApiError.notFound('User not found');

    const tenantId = explicitTenantId || customer.tenantId;
    if (!tenantId || (customer.tenantId && customer.tenantId !== tenantId)) {
      throw ApiError.forbidden('Customer does not belong to active tenant');
    }

    const storeId = await resolveOrderBranchId(tx, tenantId, explicitStoreId || customer.homeBranchId);
    const businessSnapshot = await buildBusinessSnapshot({ tenantId, storeId, tx });

    let subtotal = 0;
    let totalTax = 0;
    const orderItemsData = [];

    for (const cartItem of orderData.items) {
      const product = await tx.product.findFirst({
        where: { id: cartItem.product, tenantId }
      });

      if (!product) {
        throw ApiError.badRequest('Product not found in active tenant');
      }

      if (product.stock < cartItem.quantity) {
        throw ApiError.badRequest(`${product.name} is out of stock`);
      }

      const price = product.finalPrice ? Number(product.finalPrice) : Number(product.price);
      const itemGrossTotal = price * cartItem.quantity;

      const itemGstRate = product.gstRate || 3;
      const itemSubtotal = itemGrossTotal / (1 + itemGstRate / 100);
      const itemTax = itemGrossTotal - itemSubtotal;

      subtotal += itemSubtotal;
      totalTax += itemTax;

      orderItemsData.push({
        productId: product.id,
        name: product.name,
        quantity: cartItem.quantity,
        price,
        gstRate: itemGstRate,
        taxAmount: itemTax
      });

      await inventoryService.updateStock(product.id, -cartItem.quantity, {
        type: 'sale',
        action: 'ITEM_SOLD',
        performedBy: userId,
        tenantId,
        storeId,
        tx,
        notes: 'Online Order Sale'
      });
    }

    let discount = 0;
    if (orderData.couponCode) {
      const coupon = await tx.coupon.findUnique({
        where: { tenantId_code: { tenantId, code: orderData.couponCode } }
      });
      if (!coupon || !coupon.isActive) throw ApiError.badRequest('Invalid coupon code');

      if (coupon.discountType === 'percentage') {
        discount = subtotal * (Number(coupon.discountValue) / 100);
      } else {
        discount = Number(coupon.discountValue);
      }
      if (coupon.maxDiscount && discount > Number(coupon.maxDiscount)) {
        discount = Number(coupon.maxDiscount);
      }

      await tx.coupon.update({
        where: { id: coupon.id },
        data: { usageCount: { increment: 1 } }
      });
    }

    const shippingCost = Number(orderData.shippingCost || 0);
    const total = subtotal + totalTax + shippingCost - discount;

    if (total >= 200000 && !orderData.customerPan) {
      throw ApiError.badRequest('PAN number is required for orders above ₹2,00,000');
    }
    if (orderData.customerPan && !/^[A-Z]{5}[0-9]{4}[A-Z]{1}$/.test(orderData.customerPan)) {
      throw ApiError.badRequest('Invalid PAN card format. It should be like ABCDE1234F');
    }

    const orderNumber = storeId
      ? await nextBranchDocumentNumber({
          tenantId,
          storeId,
          docType: 'INVOICE',
          prefix: businessSnapshot?.invoicePrefix || 'INV',
          tx
        })
      : `INV-${Date.now()}`;

    const shippingAddressId =
      typeof orderData.shippingAddress === 'string'
        ? orderData.shippingAddress
        : orderData.shippingAddress?.id;

    if (!shippingAddressId) {
      throw ApiError.badRequest('Shipping address is required');
    }

    const order = await tx.order.create({
      data: {
        tenantId,
        storeId,
        orderNumber,
        userId,
        customerPan: orderData.customerPan || null,
        customerGst: orderData.customerGst || null,
        businessSnapshot,
        orderStatus: 'pending',
        paymentStatus: 'pending',
        paymentMethod: orderData.paymentMethod || 'COD',
        subTotal: subtotal,
        taxTotal: totalTax,
        shippingCost,
        discountTotal: discount,
        grandTotal: total,
        shippingAddressId,
        items: {
          create: orderItemsData.map((item) => ({
            productId: item.productId,
            quantity: item.quantity,
            unitPrice: item.price,
            totalPrice: item.price * item.quantity + item.taxAmount
          }))
        }
      },
      include: { items: true }
    });

    await tx.cartItem.deleteMany({ where: { userId } });

    logger.info(`Order created: ${order.id} (tenant: ${tenantId})`);

    if (order.paymentMethod === 'COD' || order.paymentMethod === 'cod') {
      try {
        const fullOrderForEmail = await tx.order.findUnique({
          where: { id: order.id },
          include: {
            shippingAddress: true,
            items: {
              include: {
                product: {
                  include: {
                    metalDetails: true,
                    stoneDetails: true,
                    images: true
                  }
                }
              }
            }
          }
        });

        if (customer.email) {
          const emailContent = generateOrderConfirmationEmail(fullOrderForEmail, customer, businessSnapshot);
          sendEmail({
            to: customer.email,
            emailType: 'customer',
            subject: emailContent.subject,
            text: emailContent.text,
            html: emailContent.html
          }).catch((e) => logger.error(`Order Confirmation Email error: ${e.message}`));
        }
      } catch (err) {
        logger.error(`Failed to send order email: ${err.message}`);
      }
    }

    return order;
  });

  enqueueOrderProcessing({
    orderId: createdOrder.id,
    tenantId: createdOrder.tenantId,
    status: createdOrder.orderStatus || 'pending'
  }).catch((e) => logger.warn(`Order queue dispatch failed: ${e.message}`));

  return createdOrder;
};

const getUserOrders = async (userId, options = {}, tenantId = null) => {
  const page = parseInt(options.page, 10) || 1;
  const limit = parseInt(options.limit, 10) || 20;
  const skip = (page - 1) * limit;

  const where = {
    userId,
    ...(tenantId ? { tenantId } : {})
  };

  const orders = await prisma.order.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    skip,
    take: limit,
    include: { items: { include: { product: { include: { images: true } } } } }
  });

  const total = await prisma.order.count({ where });

  return { orders, total, page, limit };
};

const getOrderById = async (orderId, userId, tenantId = null) => {
  const order = await prisma.order.findFirst({
    where: { id: orderId, userId, ...(tenantId ? { tenantId } : {}) },
    include: { items: { include: { product: { include: { images: true } } } } }
  });
  if (!order) throw ApiError.notFound('Order not found');
  return order;
};

const updateOrderStatus = async (orderId, status, note = '', tenantId = null) => {
  const order = await prisma.order.findFirst({
    where: { id: orderId, ...(tenantId ? { tenantId } : {}) }
  });
  if (!order) throw ApiError.notFound('Order not found');

  const updatedOrder = await prisma.order.update({
    where: { id: orderId },
    data: { orderStatus: status }
  });

  logger.info(`Order ${orderId} status updated to ${status}`);
  notifyOrderStatus(orderId, status).catch((e) =>
    logger.warn(`Order status notification failed: ${e.message}`)
  );
  return updatedOrder;
};

const cancelOrder = async (orderId, userId, reason, tenantId = null) => {
  return await prisma.$transaction(async (tx) => {
    const order = await tx.order.findFirst({
      where: { id: orderId, userId, ...(tenantId ? { tenantId } : {}) },
      include: { items: true }
    });

    if (!order) throw ApiError.notFound('Order not found');

    if (['SHIPPED', 'shipped', 'DELIVERED', 'delivered'].includes(order.orderStatus)) {
      throw ApiError.badRequest('Cannot cancel shipped or delivered orders');
    }

    const updatedOrder = await tx.order.update({
      where: { id: orderId },
      data: {
        orderStatus: 'cancelled'
      }
    });

    for (const item of order.items) {
      await inventoryService.updateStock(item.productId, item.quantity, {
        type: 'adjustment',
        action: 'ORDER_CANCELLED',
        referenceId: order.id,
        performedBy: userId,
        tenantId: order.tenantId,
        storeId: order.storeId,
        notes: `Order cancelled: ${reason || 'Customer request'}`,
        tx
      });
    }

    if (loyaltyService.deductPoints) {
      await loyaltyService.deductPoints(userId, Number(order.grandTotal), tx);
    }

    logger.info(`Order cancelled: ${orderId}`);
    return updatedOrder;
  });
};

const deleteOrder = async (orderId, userId, tenantId = null) => {
  return await prisma.$transaction(async (tx) => {
    const order = await tx.order.findFirst({
      where: { id: orderId, userId, ...(tenantId ? { tenantId } : {}) },
      include: { items: true }
    });

    if (!order) {
      throw ApiError.notFound('Order not found');
    }

    if (['paid', 'PAID', 'completed', 'COMPLETED'].includes(order.paymentStatus)) {
      throw ApiError.badRequest('Paid order cannot be deleted');
    }

    for (const item of order.items) {
      await inventoryService.updateStock(item.productId, item.quantity, {
        type: 'adjustment',
        action: 'PAYMENT_FAILURE_RESTORE',
        referenceId: order.id,
        performedBy: userId,
        tenantId: order.tenantId,
        storeId: order.storeId,
        notes: 'Payment failed, restoring stock',
        tx
      });
    }

    await tx.order.delete({ where: { id: orderId } });
    logger.info(`Order deleted due to payment failure: ${orderId}`);
  });
};

/**
 * E-Commerce Online Order Return + QC Status + GST Credit Note & Accounting Reversal
 */
const returnOnlineOrder = async (orderId, performedById, { reason = 'Customer return', restockStatus = 'qc_pending', customerOnlyUserId = null } = {}, tenantId = null) => {
  return await prisma.$transaction(async (tx) => {
    const order = await tx.order.findFirst({
      where: {
        id: orderId,
        ...(tenantId ? { tenantId } : {}),
        ...(customerOnlyUserId ? { userId: customerOnlyUserId } : {})
      },
      include: { items: true }
    });
    if (!order) throw ApiError.notFound('Online order not found');
    if (['returned', 'cancelled'].includes(order.orderStatus)) {
      throw ApiError.badRequest(`Order is already in "${order.orderStatus}" status`);
    }

    const updatedOrder = await tx.order.update({
      where: { id: order.id },
      data: {
        orderStatus: 'returned',
        paymentStatus: 'refunded',
        returnReason: reason,
        returnedAt: new Date()
      }
    });

    for (const item of order.items || []) {
      await inventoryService.updateStock(item.productId, item.quantity, {
        type: 'return',
        action: 'ONLINE_ORDER_RETURN',
        referenceId: order.id,
        referenceType: 'Order',
        performedBy: performedById,
        tenantId: order.tenantId,
        storeId: order.storeId || null,
        notes: `Online return (${restockStatus}): ${reason}`,
        tx
      });
      if (restockStatus !== 'active') {
        await tx.product.update({
          where: { id: item.productId },
          data: { status: restockStatus } // qc_pending or damaged
        });
      }
    }

    const creditNoteNumber = order.storeId
      ? await nextBranchDocumentNumber({
          tx,
          tenantId: order.tenantId,
          storeId: order.storeId,
          docType: 'CREDIT_NOTE',
          prefix: 'ECN',
          padLength: 4
        })
      : `ECN-${Date.now()}`;

    const taxTotal = Number(order.taxTotal || 0);
    const subTotal = Number(order.subTotal || 0);
    const grandTotal = Number(order.grandTotal || 0);

    await tx.invoice.create({
      data: {
        tenantId: order.tenantId,
        storeId: order.storeId || null,
        invoiceNumber: creditNoteNumber,
        invoiceType: 'CREDIT_NOTE',
        cgstAmount: Number((taxTotal / 2).toFixed(2)),
        sgstAmount: Number((taxTotal / 2).toFixed(2)),
        igstAmount: 0,
        businessSnapshot: order.businessSnapshot || null
      }
    });

    const acctRows = [];
    if (subTotal > 0) {
      acctRows.push({
        tenantId: order.tenantId,
        storeId: order.storeId || null,
        voucherType: 'CREDIT_NOTE',
        voucherNumber: creditNoteNumber,
        accountCode: '4001_SALES',
        accountName: 'Sales Returns (Online)',
        debit: subTotal,
        credit: 0,
        referenceType: 'Order',
        referenceId: order.id,
        narration: `Online return ${order.orderNumber}: ${reason}`,
        createdById: performedById
      });
    }
    if (taxTotal > 0) {
      acctRows.push({
        tenantId: order.tenantId,
        storeId: order.storeId || null,
        voucherType: 'CREDIT_NOTE',
        voucherNumber: creditNoteNumber,
        accountCode: '2200_GST_OUTPUT',
        accountName: 'GST Output Reversal',
        debit: taxTotal,
        credit: 0,
        referenceType: 'Order',
        referenceId: order.id,
        narration: `GST reversal on online return ${order.orderNumber}`,
        createdById: performedById
      });
    }
    if (grandTotal > 0) {
      acctRows.push({
        tenantId: order.tenantId,
        storeId: order.storeId || null,
        voucherType: 'CREDIT_NOTE',
        voucherNumber: creditNoteNumber,
        accountCode: '1002_BANK',
        accountName: 'Online Refund Settlement',
        debit: 0,
        credit: grandTotal,
        referenceType: 'Order',
        referenceId: order.id,
        narration: `Refund on online order ${order.orderNumber}`,
        createdById: performedById
      });
    }
    if (acctRows.length > 0 && tx.accountingEntry) {
      await tx.accountingEntry.createMany({ data: acctRows });
    }

    if (loyaltyService.deductPoints && grandTotal > 0) {
      await loyaltyService.deductPoints(order.userId, grandTotal, tx);
    }

    return { order: updatedOrder, creditNoteNumber };
  });
};

const verifyPrice = async (items, tenantId = null) => {
  let subtotal = 0;
  let totalTax = 0;

  for (const item of items) {
    const product = await prisma.product.findFirst({
      where: { id: item.product, ...(tenantId ? { tenantId } : {}) }
    });
    if (!product) throw ApiError.notFound('Product not found');

    const price = product.finalPrice ? Number(product.finalPrice) : Number(product.price);
    const itemGrossTotal = price * item.quantity;

    const itemGstRate = product.gstRate || 3;
    const itemSubtotal = itemGrossTotal / (1 + itemGstRate / 100);
    const itemTax = itemGrossTotal - itemSubtotal;

    subtotal += itemSubtotal;
    totalTax += itemTax;
  }

  const shippingCost = 0;
  const total = subtotal + totalTax + shippingCost;

  return { subtotal, tax: totalTax, shippingCost, total };
};

const generateBulkInvoicesZip = async (orderIds = [], userId, isAdmin = false, tenantId = null) => {
  if (!Array.isArray(orderIds) || orderIds.length === 0) {
    throw ApiError.badRequest('orderIds array is required');
  }
  const orders = await prisma.order.findMany({
    where: {
      id: { in: orderIds.slice(0, 100) },
      ...(tenantId ? { tenantId } : {}),
      ...(!isAdmin ? { userId } : {})
    },
    include: {
      user: { select: { name: true, phone: true, email: true } },
      items: { include: { product: { select: { name: true } } } }
    }
  });
  if (orders.length === 0) throw ApiError.notFound('No matching orders found');

  const files = orders.map((order) => {
    const snap = order.businessSnapshot || {};
    const lines = [
      `Business: ${snap.displayName || snap.businessName || 'SAKK JEWEL ERP'}`,
      snap.gstin ? `GSTIN: ${snap.gstin}` : '',
      `Invoice/Order: ${order.orderNumber}`,
      `Date: ${new Date(order.createdAt).toISOString().split('T')[0]}`,
      `Customer: ${order.user?.name || 'Customer'} (${order.user?.phone || ''})`,
      `Status: ${order.orderStatus} | Payment: ${order.paymentStatus}`,
      '------------------------------------------------------------',
      ...(order.items || []).map(
        (i) => `${i.product?.name || i.productId} x${i.quantity}  INR ${Number(i.totalPrice || 0).toFixed(2)}`
      ),
      '------------------------------------------------------------',
      `Subtotal: INR ${Number(order.subTotal || 0).toFixed(2)}`,
      `Tax:      INR ${Number(order.taxTotal || 0).toFixed(2)}`,
      `Total:    INR ${Number(order.grandTotal || 0).toFixed(2)}`
    ].filter(Boolean);
    return {
      name: `invoice-${order.orderNumber || order.id}.pdf`,
      data: buildMinimalPdfBuffer(`Tax Invoice - ${order.orderNumber}`, lines)
    };
  });

  return buildZipBuffer(files);
};

module.exports = {
  createOrder,
  verifyPrice,
  getUserOrders,
  getOrderById,
  updateOrderStatus,
  cancelOrder,
  returnOnlineOrder,
  deleteOrder,
  generateBulkInvoicesZip
};
