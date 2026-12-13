const prisma = require('../../config/prisma');
const ApiError = require('../../utils/ApiError');
const logger = require('../../utils/logger');
const { generatePDF, amountToWords } = require('../../utils/pdfService');
const { sendEmail } = require('../../jobs/email.job');
const { generateInvoiceEmail } = require('../../utils/emailTemplates');
const { nextBranchDocumentNumber, buildBusinessSnapshot } = require('../../utils/businessSnapshot');

const generateInvoice = async (orderId, adminId, tenantId, fallbackBranchId = null, templateFormat = null) => {
  let order = await prisma.order.findFirst({
    where: { id: orderId, ...(tenantId ? { tenantId } : {}) },
    include: {
      user: { include: { addresses: true } },
      shippingAddress: true,
      items: {
        include: {
          product: { include: { metalDetails: true, stoneDetails: true, images: true } }
        }
      }
    }
  });

  let isPosOrder = false;

  if (!order) {
    order = await prisma.pOSOrder.findFirst({
      where: { id: orderId, ...(tenantId ? { tenantId } : {}) },
      include: {
        store: { include: { invoiceSettings: true } },
        staff: { select: { name: true } },
        customer: { include: { addresses: true } },
        items: {
          include: {
            product: { include: { metalDetails: true, stoneDetails: true, images: true } }
          }
        }
      }
    });
    if (order) {
      isPosOrder = true;
      order.user = order.customer;
    }
  }

  if (!order) throw ApiError.notFound('Order not found');

  const resolvedTenantId = tenantId || order.tenantId;
  const resolvedStoreId = order.storeId || fallbackBranchId || null;

  // Return existing invoice if already generated (idempotent)
  const existing = await prisma.invoice.findFirst({
    where: {
      tenantId: resolvedTenantId,
      ...(isPosOrder ? { posOrderId: order.id } : { orderId: order.id })
    }
  });
  if (existing) {
    return { invoice: existing, message: 'Invoice fetched successfully' };
  }

  const businessSnapshot =
    order.businessSnapshot ||
    (await buildBusinessSnapshot({ tenantId: resolvedTenantId, storeId: resolvedStoreId }));

  const invoiceNumber = isPosOrder && order.orderNumber
    ? order.orderNumber
    : resolvedStoreId
      ? await nextBranchDocumentNumber({
          tenantId: resolvedTenantId,
          storeId: resolvedStoreId,
          docType: 'INVOICE',
          prefix: businessSnapshot?.invoicePrefix || 'INV'
        })
      : `INV-${Date.now()}`;

  const dueDate = new Date();
  dueDate.setDate(dueDate.getDate() + 7);

  const invoice = await prisma.invoice.create({
    data: {
      tenantId: resolvedTenantId,
      storeId: resolvedStoreId,
      [isPosOrder ? 'posOrderId' : 'orderId']: order.id,
      invoiceNumber,
      date: new Date(),
      dueDate,
      templateFormat: templateFormat || businessSnapshot?.invoiceTemplateId || 'a4',
      businessSnapshot
    }
  });

  logger.info(`Invoice generated: ${invoice.invoiceNumber} (tenant: ${resolvedTenantId})`);

  if (order.user && order.user.email) {
    try {
      const emailContent = generateInvoiceEmail(invoice, order, order.user, businessSnapshot);
      await sendEmail({
        to: order.user.email,
        emailType: 'customer',
        subject: emailContent.subject,
        text: emailContent.text,
        html: emailContent.html
      });
    } catch (err) {
      logger.error(`Failed to queue invoice email for ${order.user.email}: ${err.message}`);
    }
  }

  return { invoice, message: 'Invoice generated successfully' };
};

const downloadInvoice = async (invoiceId, tenantId, formatOverride = null) => {
  const invoice = await prisma.invoice.findFirst({
    where: { id: invoiceId, ...(tenantId ? { tenantId } : {}) },
    include: {
      store: { include: { invoiceSettings: true } },
      order: {
        include: {
          user: { include: { addresses: true } },
          shippingAddress: true,
          items: { include: { product: { include: { metalDetails: true, stoneDetails: true } } } }
        }
      },
      posOrder: {
        include: {
          staff: { select: { name: true } },
          store: { include: { invoiceSettings: true } },
          customer: { include: { addresses: true } },
          items: { include: { product: { include: { metalDetails: true, stoneDetails: true } } } }
        }
      }
    }
  });

  if (!invoice) throw ApiError.notFound('Invoice not found');

  const order = invoice.order || invoice.posOrder;
  if (!order) throw ApiError.notFound('Order not found');
  if (invoice.posOrder) {
    order.user = invoice.posOrder.customer;
  }

  const goldRatesList = await prisma.goldRate.findMany({
    where: { tenantId: invoice.tenantId },
    orderBy: [{ effectiveDate: 'desc' }, { createdAt: 'desc' }],
    take: 10
  });
  const goldRates = {};
  for (const r of goldRatesList) {
    const key = `${String(r.metal).toLowerCase()}_${String(r.purity).toLowerCase()}`;
    if (!goldRates[key]) goldRates[key] = Number(r.ratePerGram);
  }

  // Always prefer the immutable businessSnapshot stored at billing time!
  const snapshot =
    invoice.businessSnapshot ||
    order.businessSnapshot ||
    (await buildBusinessSnapshot({ tenantId: invoice.tenantId, storeId: invoice.storeId || order.storeId }));

  const storeForTemplate = snapshot || invoice.store || invoice.posOrder?.store || {};
  const shippingAddress = order.shippingAddress || {};

  const pdfBuffer = await generatePDF('invoice', {
    invoice,
    order,
    store: storeForTemplate,
    snapshot: storeForTemplate,
    templateFormat: formatOverride || invoice.templateFormat || storeForTemplate.invoiceTemplateId || 'a4',
    shippingAddress,
    goldRates,
    amountInWords: amountToWords(Number(order.grandTotal || order.subTotal || 0)),
    adminName: order.staff?.name || 'Sales Executive'
  });

  return {
    buffer: pdfBuffer,
    fileName: `INV-${invoice.invoiceNumber}.pdf`
  };
};

const getAllInvoices = async (filters = {}, options = {}) => {
  const { page = 1, limit = 10, sortBy = 'createdAt', sortOrder = 'desc' } = options;
  const skip = (Number(page) - 1) * Number(limit);

  const [invoices, total] = await Promise.all([
    prisma.invoice.findMany({
      where: filters,
      orderBy: { [sortBy]: sortOrder },
      skip,
      take: Number(limit),
      include: {
        store: { select: { id: true, name: true, shop_id: true } },
        order: { select: { id: true, orderNumber: true, grandTotal: true, user: { select: { name: true, phone: true, email: true } } } },
        posOrder: { select: { id: true, orderNumber: true, grandTotal: true, customer: { select: { name: true, phone: true, email: true } } } }
      }
    }),
    prisma.invoice.count({ where: filters })
  ]);

  return { invoices, total, page: Number(page), limit: Number(limit) };
};

const deleteInvoice = async (invoiceId, tenantId) => {
  const invoice = await prisma.invoice.findFirst({ where: { id: invoiceId, ...(tenantId ? { tenantId } : {}) } });
  if (!invoice) throw ApiError.notFound('Invoice not found');
  await prisma.invoice.delete({ where: { id: invoice.id } });
};

/**
 * Generates standard GSTN e-Invoice Schema v1.1 JSON payload + e-Way Bill transport skeleton
 * ready for NIC IRP portal upload or GSP/ASP submission.
 */
const generateEInvoicePayload = async (invoiceId, tenantId) => {
  const invoice = await prisma.invoice.findFirst({
    where: { id: invoiceId, tenantId },
    include: {
      store: { include: { invoiceSettings: true } },
      posOrder: { include: { customer: true, items: { include: { product: true } } } },
      order: { include: { user: true, shippingAddress: true, items: { include: { product: true } } } }
    }
  });
  if (!invoice) throw ApiError.notFound('Invoice not found');

  const sourceOrder = invoice.posOrder || invoice.order || {};
  const buyer = invoice.posOrder?.customer || invoice.order?.user || {};
  const snap = invoice.businessSnapshot || invoice.store?.invoiceSettings || {};
  const items = (sourceOrder.items || []).map((it, idx) => {
    const qty = Number(it.quantity || 1);
    const assAmt = Number(it.totalPrice ? Number(it.totalPrice) - Number(it.taxAmount || 0) : Number(it.unitPrice || 0) * qty);
    const gstRate = Number(it.product?.gstRate ?? 3);
    const igst = Number(invoice.igstAmount || 0) > 0 ? Number(((assAmt * gstRate) / 100).toFixed(2)) : 0;
    const cgst = igst > 0 ? 0 : Number(((assAmt * (gstRate / 2)) / 100).toFixed(2));
    const sgst = cgst;
    return {
      SlNo: String(idx + 1),
      PrdDesc: it.product?.name || 'Gold Jewellery',
      IsServc: 'N',
      HsnCd: it.product?.hsnCode || '7113',
      Qty: qty,
      Unit: 'PCS',
      UnitPrice: Number(it.unitPrice || 0),
      TotAmt: assAmt,
      AssAmt: assAmt,
      GstRt: gstRate,
      IgstAmt: igst,
      CgstAmt: cgst,
      SgstAmt: sgst,
      TotItemVal: Number((assAmt + igst + cgst + sgst).toFixed(2))
    };
  });

  const docTypeCode = invoice.invoiceType === 'CREDIT_NOTE' ? 'CRN' : invoice.invoiceType === 'DEBIT_NOTE' ? 'DBN' : 'INV';

  return {
    Version: '1.1',
    TranDtls: { TaxSch: 'GST', SupTyp: buyer.gstNumber || sourceOrder.customerGst ? 'B2B' : 'B2C' },
    DocDtls: {
      Typ: docTypeCode,
      No: invoice.invoiceNumber,
      Dt: new Date(invoice.date || invoice.createdAt).toLocaleDateString('en-GB')
    },
    SellerDtls: {
      Gstin: snap.gstin || '',
      LglNm: snap.legalName || snap.businessName || '',
      Addr1: snap.address || '',
      Stcd: invoice.placeOfSupplyStateCode || snap.stateCode || '27'
    },
    BuyerDtls: {
      Gstin: buyer.gstNumber || sourceOrder.customerGst || 'URP',
      LglNm: buyer.name || 'Walk-in Customer',
      Pos: invoice.placeOfSupplyStateCode || snap.stateCode || '27'
    },
    ItemList: items,
    ValDtls: {
      AssVal: Number(sourceOrder.subTotal || 0),
      CgstVal: Number(invoice.cgstAmount || 0),
      SgstVal: Number(invoice.sgstAmount || 0),
      IgstVal: Number(invoice.igstAmount || 0),
      TotInvVal: Number(sourceOrder.grandTotal || 0)
    },
    EwbDtls: {
      TransMode: '1',
      Distance: 0,
      VehicleType: 'R'
    }
  };
};

module.exports = {
  generateInvoice,
  downloadInvoice,
  getAllInvoices,
  deleteInvoice,
  generateEInvoicePayload
};
