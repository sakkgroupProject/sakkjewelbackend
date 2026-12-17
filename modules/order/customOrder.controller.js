const prisma = require('../../config/prisma');
const ApiError = require('../../utils/ApiError');
const { asyncHandler } = require('../../middlewares/error.middleware');
const { uploadImage } = require('../../config/s3');
const { sendEmail } = require('../../jobs/email.job');
const { nextBranchDocumentNumber, buildBusinessSnapshot } = require('../../utils/businessSnapshot');

const STAFF_OVERRIDE_ROLES = [
  'admin',
  'super_admin',
  'business_owner',
  'tenant_admin',
  'branch_manager',
  'store_manager'
];

const isStaffManager = (req) =>
  STAFF_OVERRIDE_ROLES.includes(req.user?.role) ||
  STAFF_OVERRIDE_ROLES.includes(req.tenantMembership?.roleCode);

exports.createCustomOrder = asyncHandler(async (req, res) => {
  let payload = req.body;
  if (req.body.data) {
    try {
      payload = JSON.parse(req.body.data);
    } catch (e) {
      throw new ApiError(400, 'Invalid JSON data payload');
    }
  }

  if (!payload.jewelryType) {
    throw new ApiError(400, 'jewellery type is required');
  }

  const tenantId = req.tenantId;
  const storeId = req.branchId || req.user.homeBranchId || null;

  const targetCustomerId = payload.customerId || req.user.id;
  if (payload.customerId) {
    const customerExists = await prisma.user.findFirst({
      where: { id: payload.customerId, tenantId }
    });
    if (!customerExists) {
      throw new ApiError(404, 'Selected customer does not belong to this shop');
    }
  }

  const customOrderData = {
    tenantId,
    storeId,
    jewelryType: payload.jewelryType,
    customerId: targetCustomerId,
    status: payload.status || 'Draft',
    metalPreferences: payload.metalPreferences || {},
    stonePreferences: payload.stonePreferences || {},
    personalization: payload.personalization || {},
    designPreviewImages: payload.designPreviewImages || [],
    pricingBreakdown: payload.pricingBreakdown || {},
    adminNotes: payload.adminNotes || ''
  };

  if (req.file) {
    const imageResult = await uploadImage(req.file.path, `tenants/${tenantId}/custom-orders`);
    customOrderData.personalization = {
      ...customOrderData.personalization,
      referenceImage: imageResult.url
    };
    customOrderData.designPreviewImages = [
      { url: imageResult.url, public_id: imageResult.public_id }
    ];
  }

  const { totalMetalCost, totalStoneCost, makingCharges, taxAmount } = customOrderData.pricingBreakdown;
  const calculatedTotal =
    (Number(totalMetalCost) || 0) +
    (Number(totalStoneCost) || 0) +
    (Number(makingCharges) || 0) +
    (Number(taxAmount) || 0);
  customOrderData.pricingBreakdown.finalTotal =
    customOrderData.pricingBreakdown.finalTotal || calculatedTotal;

  const snapshot = await buildBusinessSnapshot({ tenantId, storeId });
  const orderNumber = storeId
    ? await nextBranchDocumentNumber({
      tenantId,
      storeId,
      docType: 'CUSTOM',
      prefix: `${snapshot?.invoicePrefix || 'INV'}-CUS`
    })
    : `CUS-${Date.now()}`;

  const customOrder = await prisma.customOrder.create({
    data: {
      ...customOrderData,
      orderNumber,
      description: payload.description || `Custom ${payload.jewelryType || 'jewellery'} Order`,
      estimatedPrice: calculatedTotal || 0
    },
    include: { customer: { select: { id: true, name: true, email: true, phone: true } } }
  });

  if (payload.customerEmail) {
    const customerName = payload.customerName || req.user?.name || 'Customer';
    const shopName = snapshot.businessName || snapshot.branchName || 'jewellery Store';
    const logoHtml = snapshot.logoUrl
      ? `<img src="${snapshot.logoUrl}" alt="${shopName}" style="max-width: 180px; height: auto;" />`
      : `<h2 style="margin:0;color:#111;">${shopName}</h2>`;

    const emailSubject =
      payload.orderSource === 'Builder'
        ? `${shopName} — Your Custom Design Request Received`
        : `${shopName} — Thank You for Your Distinguished Selection`;

    const emailHtml = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #333;">
        <div style="text-align: center; margin-bottom: 20px;">${logoHtml}</div>
        <hr style="border: 0; border-top: 1px solid #ccc; margin: 20px 0;">
        <p>Dear ${customerName},</p>
        <p>We have received your custom jewellery request (<strong>${orderNumber}</strong>) at <strong>${shopName}</strong>.</p>
        <div style="background: #f9f9f9; padding: 15px; border-radius: 5px; margin: 20px 0;">
          <h4 style="margin-top: 0;">Design Specifications</h4>
          <ul style="list-style: none; padding: 0;">
            <li><strong>jewellery Type:</strong> ${payload.jewelryType || 'N/A'}</li>
            <li><strong>Metal:</strong> ${payload.metalPreferences?.purity || ''} ${payload.metalPreferences?.metalColor || ''} ${payload.metalPreferences?.metalType || ''}</li>
            <li><strong>Stone:</strong> ${payload.stonePreferences?.stoneType || 'N/A'}</li>
          </ul>
        </div>
        <p>With warm regards,<br/><strong>${shopName}</strong></p>
        ${snapshot.phone || snapshot.email ? `<p style="font-size:12px;color:#666;">${snapshot.phone || ''} ${snapshot.email ? '| ' + snapshot.email : ''}</p>` : ''}
        <p style="font-size:11px;color:#888;">Powered by SAKK JEWEL ERP</p>
      </div>
    `;

    await sendEmail({
      to: payload.customerEmail,
      cc: snapshot.email || undefined,
      subject: emailSubject,
      html: emailHtml,
      emailType: 'customer'
    });
  }

  res.status(201).json({
    success: true,
    message: 'Custom design saved successfully',
    data: customOrder
  });
});

exports.getMyCustomOrders = asyncHandler(async (req, res) => {
  const customOrders = await prisma.customOrder.findMany({
    where: { tenantId: req.tenantId, customerId: req.user.id },
    orderBy: { createdAt: 'desc' }
  });

  res.status(200).json({
    success: true,
    count: customOrders.length,
    data: customOrders
  });
});

exports.updateCustomOrder = asyncHandler(async (req, res) => {
  const customOrder = await prisma.customOrder.findFirst({
    where: { id: req.params.id, tenantId: req.tenantId }
  });

  if (!customOrder) {
    throw new ApiError(404, 'Custom order not found');
  }

  if (customOrder.customerId !== req.user.id && !isStaffManager(req)) {
    throw new ApiError(403, 'Not authorized to update this custom order');
  }

  let payload = req.body;
  if (req.body.data) {
    try {
      payload = JSON.parse(req.body.data);
    } catch (e) {
      throw new ApiError(400, 'Invalid JSON data payload');
    }
  }

  if (
    isStaffManager(req) ||
    (payload.status === 'Quote_Requested' && customOrder.status === 'Draft')
  ) {
    // keep payload.status
  } else {
    delete payload.status;
  }
  delete payload.user;

  const updateData = { ...payload };
  if (updateData.metalDetails) {
    updateData.metalPreferences = updateData.metalDetails;
    delete updateData.metalDetails;
  }
  if (updateData.stoneDetails) {
    updateData.stonePreferences = updateData.stoneDetails;
    delete updateData.stoneDetails;
  }
  if (updateData.sizeDetails) {
    updateData.personalization = {
      ...(updateData.personalization || {}),
      sizeDetails: updateData.sizeDetails
    };
    delete updateData.sizeDetails;
  }

  delete updateData._id;
  delete updateData.__v;
  delete updateData.tenantId;
  delete updateData.customerId;
  delete updateData.createdAt;
  delete updateData.updatedAt;

  if (req.file) {
    const imageResult = await uploadImage(req.file.path, `tenants/${req.tenantId}/custom-orders`);
    updateData.personalization = {
      ...(customOrder.personalization || {}),
      ...(updateData.personalization || {}),
      referenceImage: imageResult.url
    };
    updateData.designPreviewImages = [
      { url: imageResult.url, public_id: imageResult.public_id }
    ];
  }

  if (updateData.pricingBreakdown) {
    const pb = updateData.pricingBreakdown;
    const totalMetalCost = Number(pb.totalMetalCost) || 0;
    const totalStoneCost = Number(pb.totalStoneCost) || 0;
    const makingCharges = Number(pb.makingCharges) || 0;
    const taxAmount = Number(pb.taxAmount) || 0;
    pb.finalTotal = pb.finalTotal || totalMetalCost + totalStoneCost + makingCharges + taxAmount;
    updateData.estimatedPrice = pb.finalTotal;
  }

  const updatedCustomOrder = await prisma.customOrder.update({
    where: { id: customOrder.id },
    data: updateData,
    include: { customer: { select: { id: true, name: true, email: true, phone: true } } }
  });

  res.status(200).json({
    success: true,
    message: 'Custom design updated successfully',
    data: updatedCustomOrder
  });
});

exports.getAllCustomOrders = asyncHandler(async (req, res) => {
  const page = parseInt(req.query.page, 10) || 1;
  const limit = parseInt(req.query.limit, 10) || 10;
  const skip = (page - 1) * limit;

  const where = { tenantId: req.tenantId };
  if (req.query.status) where.status = req.query.status;
  if (req.branchId) where.storeId = req.branchId;
  if (req.query.search) {
    const q = String(req.query.search).trim();
    if (q) {
      where.OR = [
        { orderNumber: { contains: q, mode: 'insensitive' } },
        { jewelryType: { contains: q, mode: 'insensitive' } },
        { customer: { name: { contains: q, mode: 'insensitive' } } },
        { customer: { phone: { contains: q, mode: 'insensitive' } } }
      ];
    }
  }
  if (req.query.from || req.query.to) {
    where.createdAt = {};
    if (req.query.from) where.createdAt.gte = new Date(req.query.from);
    if (req.query.to) {
      const toDate = new Date(req.query.to);
      toDate.setHours(23, 59, 59, 999);
      where.createdAt.lte = toDate;
    }
  }

  const total = await prisma.customOrder.count({ where });

  const customOrders = await prisma.customOrder.findMany({
    where,
    include: { customer: { select: { name: true, email: true, phone: true } } },
    orderBy: { createdAt: 'desc' },
    skip,
    take: limit
  });

  res.status(200).json({
    success: true,
    count: customOrders.length,
    pagination: {
      page,
      limit,
      total,
      pages: Math.ceil(total / limit)
    },
    data: customOrders
  });
});

exports.getCustomOrderById = asyncHandler(async (req, res) => {
  const customOrder = await prisma.customOrder.findFirst({
    where: { id: req.params.id, tenantId: req.tenantId },
    include: { customer: { select: { id: true, name: true, email: true, phone: true } } }
  });

  if (!customOrder) {
    throw new ApiError(404, 'Custom order not found');
  }

  if (customOrder.customerId !== req.user.id && !isStaffManager(req)) {
    throw new ApiError(403, 'Not authorized to access this custom order');
  }

  res.status(200).json({
    success: true,
    data: customOrder
  });
});

exports.updateCustomOrderStatus = asyncHandler(async (req, res) => {
  const { status, adminNotes } = req.body;
  const { assertPeriodUnlocked } = require('../accounting/accounting.service');
  await assertPeriodUnlocked(req.tenantId, new Date());

  const updatedCustomOrder = await prisma.$transaction(async (tx) => {
    const customOrder = await tx.customOrder.findFirst({
      where: { id: req.params.id, tenantId: req.tenantId }
    });

    if (!customOrder) {
      throw new ApiError(404, 'Custom order not found');
    }

    const collectedAmount = Number(req.body.collectedAmount || 0);
    const isFinalDelivery = ['delivered', 'completed'].includes(String(status || '').toLowerCase());
    const updateData = {};
    if (status) updateData.status = status;
    if (adminNotes !== undefined) updateData.adminNotes = adminNotes;
    if (collectedAmount > 0 && !isFinalDelivery) {
      updateData.advancePaid = Number((Number(customOrder.advancePaid || 0) + collectedAmount).toFixed(2));
    }

    const updated = await tx.customOrder.update({
      where: { id: customOrder.id },
      data: updateData
    });

    const priorAdvance = Number(customOrder.advancePaid || 0);
    if ((collectedAmount > 0 || (isFinalDelivery && priorAdvance > 0)) && tx.accountingEntry) {
      const mode = String(req.body.paymentMethod || 'cash').toLowerCase();
      const isCash = mode === 'cash';
      const rows = [];

      if (collectedAmount > 0) {
        if (isCash && customOrder.storeId) {
          const cashbookService = require('../accounting/cashbook.service');
          await cashbookService.updateCashbookOnEventPrisma(customOrder.storeId, collectedAmount, 'cash', 'sale', tx);
        }
        rows.push({
          tenantId: req.tenantId,
          storeId: customOrder.storeId || null,
          voucherType: isFinalDelivery ? 'SALES' : 'RECEIPT',
          voucherNumber: customOrder.orderNumber,
          accountCode: isCash ? '1001_CASH' : '1002_BANK',
          accountName: isCash ? 'Branch Cash in Hand' : 'Branch Bank / Card / UPI',
          debit: collectedAmount,
          credit: 0,
          referenceType: 'CustomOrder',
          referenceId: customOrder.id,
          narration: `Custom Order ${customOrder.orderNumber} (${isFinalDelivery ? 'settlement' : 'advance'})`,
          createdById: req.user.id
        });
      }

      if (isFinalDelivery) {
        const totalSaleValue = Number((collectedAmount + priorAdvance).toFixed(2));
        const gstAmt = Number(req.body.gstAmount ?? Number(((totalSaleValue * 3) / 103).toFixed(2)));
        const netRev = Number(Math.max(0, totalSaleValue - gstAmt).toFixed(2));

        if (priorAdvance > 0) {
          rows.push({
            tenantId: req.tenantId,
            storeId: customOrder.storeId || null,
            voucherType: 'SALES',
            voucherNumber: customOrder.orderNumber,
            accountCode: '2100_CUSTOMER_ADVANCE',
            accountName: 'Customer Advance Reclassified on Delivery',
            debit: priorAdvance,
            credit: 0,
            referenceType: 'CustomOrder',
            referenceId: customOrder.id,
            narration: `Reclassify advance on delivery (${customOrder.orderNumber})`,
            createdById: req.user.id
          });
        }
        if (netRev > 0) {
          rows.push({
            tenantId: req.tenantId,
            storeId: customOrder.storeId || null,
            voucherType: 'SALES',
            voucherNumber: customOrder.orderNumber,
            accountCode: '4001_SALES',
            accountName: 'Custom jewellery Sales Revenue',
            debit: 0,
            credit: netRev,
            referenceType: 'CustomOrder',
            referenceId: customOrder.id,
            narration: `Custom Order ${customOrder.orderNumber} final delivery`,
            createdById: req.user.id
          });
        }
        if (gstAmt > 0) {
          rows.push({
            tenantId: req.tenantId,
            storeId: customOrder.storeId || null,
            voucherType: 'SALES',
            voucherNumber: customOrder.orderNumber,
            accountCode: '2200_GST_OUTPUT',
            accountName: 'GST Output Payable',
            debit: 0,
            credit: gstAmt,
            referenceType: 'CustomOrder',
            referenceId: customOrder.id,
            narration: `Custom Order ${customOrder.orderNumber} GST output`,
            createdById: req.user.id
          });
        }
      } else if (collectedAmount > 0) {
        rows.push({
          tenantId: req.tenantId,
          storeId: customOrder.storeId || null,
          voucherType: 'RECEIPT',
          voucherNumber: customOrder.orderNumber,
          accountCode: '2100_CUSTOMER_ADVANCE',
          accountName: 'Customer Advance Liability',
          debit: 0,
          credit: collectedAmount,
          referenceType: 'CustomOrder',
          referenceId: customOrder.id,
          narration: `Custom Order ${customOrder.orderNumber} advance`,
          createdById: req.user.id
        });
      }

      if (rows.length > 0) {
        await tx.accountingEntry.createMany({ data: rows });
      }
    }

    return updated;
  });

  res.status(200).json({
    success: true,
    message: 'Custom order status updated',
    data: updatedCustomOrder
  });
});

exports.deleteCustomOrder = asyncHandler(async (req, res) => {
  const customOrder = await prisma.customOrder.findFirst({
    where: { id: req.params.id, tenantId: req.tenantId }
  });

  if (!customOrder) {
    throw new ApiError(404, 'Custom order not found');
  }

  if (customOrder.customerId !== req.user.id && !isStaffManager(req)) {
    throw new ApiError(403, 'Not authorized to delete this custom order');
  }

  await prisma.customOrder.delete({ where: { id: customOrder.id } });

  res.status(200).json({
    success: true,
    message: 'Custom order deleted successfully'
  });
});
