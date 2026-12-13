const prisma = require('../../config/prisma');
const ApiError = require('../../utils/ApiError');
const { asyncHandler } = require('../../middlewares/error.middleware');
const { nextBranchDocumentNumber, buildBusinessSnapshot, resolveBranchIdForTenant } = require('../../utils/businessSnapshot');
const { generateRepairVoucherNumber } = require('../../utils/invoiceNumberGenerator');

const resolveRepairVoucher = async (tenantId, storeId, shopCode) => {
  const effectiveStoreId = await resolveBranchIdForTenant({ tenantId, storeId });
  if (effectiveStoreId) {
    return await nextBranchDocumentNumber({
      tenantId,
      storeId: effectiveStoreId,
      docType: 'REPAIR',
      prefix: `${shopCode || 'REP'}-REP`,
      padLength: 4
    });
  }
  return await generateRepairVoucherNumber(prisma, tenantId);
};

exports.createRepair = asyncHandler(async (req, res) => {
  const tenantId = req.tenantId;
  let finalStoreId = req.branchId || req.body.storeId || req.body.store || null;

  if (finalStoreId) {
    const store = await prisma.store.findFirst({
      where: {
        tenantId,
        OR: [{ id: String(finalStoreId) }, { shop_id: String(finalStoreId) }]
      }
    });
    finalStoreId = store ? store.id : null;
  }

  const businessSnapshot = await buildBusinessSnapshot({ tenantId, storeId: finalStoreId });
  const receiptVoucher = await resolveRepairVoucher(tenantId, finalStoreId, businessSnapshot?.invoicePrefix || req.shopCode);

  const { items, repairBagNumber, deliveryDate, remarks } = req.body;
  const itemDescription =
    items && items.length > 0 ? items.map((i) => i.article).join(', ') : req.body.itemDescription || 'Repair Intake';

  const repairDetails = JSON.stringify({
    items: items || [],
    repairBagNumber: repairBagNumber || '',
    remarks: remarks || ''
  });

  const newRepair = await prisma.repair.create({
    data: {
      tenantId,
      receiptVoucher,
      customerId: req.body.customer || req.body.customerId,
      storeId: finalStoreId,
      billedById: req.user.id,
      itemDescription,
      repairDetails,
      estimatedCost: req.body.estimatedCost ? Number(req.body.estimatedCost) : 0,
      status: req.body.status || 'received',
      dueDate: deliveryDate ? new Date(deliveryDate) : req.body.dueDate ? new Date(req.body.dueDate) : null,
      notes: remarks || req.body.notes || '',
      businessSnapshot
    }
  });

  res.status(201).json({
    status: 'success',
    data: {
      ...newRepair,
      items: items || [],
      repairBagNumber: repairBagNumber || '',
      remarks: remarks || ''
    }
  });
});

exports.getAllRepairs = asyncHandler(async (req, res) => {
  const andConditions = [{ tenantId: req.tenantId }];

  if (req.branchId && (!req.membership?.canAccessAllBranches || req.query.branchOnly === 'true')) {
    andConditions.push({ storeId: req.branchId });
  }

  if (req.query.customer) {
    andConditions.push({ customerId: req.query.customer });
  }

  if (req.query.type === 'internal') {
    andConditions.push({ repairDetails: { contains: '"isInternal":true' } });
  } else if (req.query.type === 'customer') {
    andConditions.push({ NOT: { repairDetails: { contains: '"isInternal":true' } } });
  }

  if (req.query.status && req.query.status !== 'all') {
    if (req.query.status === 'in-progress' || req.query.status === 'in_progress') {
      andConditions.push({ status: { in: ['in-progress', 'in_progress', 'received'] } });
    } else {
      andConditions.push({ status: req.query.status });
    }
  }

  if (req.query.search && req.query.search.trim()) {
    const s = req.query.search.trim();
    andConditions.push({
      OR: [
        { receiptVoucher: { contains: s, mode: 'insensitive' } },
        { itemDescription: { contains: s, mode: 'insensitive' } },
        { repairDetails: { contains: s, mode: 'insensitive' } },
        { notes: { contains: s, mode: 'insensitive' } },
        { customer: { name: { contains: s, mode: 'insensitive' } } },
        { customer: { phone: { contains: s, mode: 'insensitive' } } }
      ]
    });
  }

  if (req.query.startDate && req.query.endDate) {
    let start = new Date(req.query.startDate);
    let end = new Date(req.query.endDate);
    if (isNaN(start.getTime())) start = new Date();
    if (isNaN(end.getTime())) end = new Date();
    if (typeof req.query.endDate === 'string' && req.query.endDate.length <= 10) {
      end.setHours(23, 59, 59, 999);
    }
    if (start > end) { const tmp = start; start = end; end = tmp; }
    andConditions.push({ createdAt: { gte: start, lte: end } });
  } else if (req.query.date) {
    const start = new Date(req.query.date);
    start.setHours(0, 0, 0, 0);
    const end = new Date(req.query.date);
    end.setHours(23, 59, 59, 999);
    andConditions.push({ createdAt: { gte: start, lte: end } });
  }

  const where = { AND: andConditions };
  const page = parseInt(req.query.page, 10) || 1;
  const limit = parseInt(req.query.limit, 10) || 10;
  const skip = (page - 1) * limit;

  const [repairs, total] = await Promise.all([
    prisma.repair.findMany({
      where,
      include: {
        customer: { select: { id: true, name: true, phone: true, email: true, addresses: true } },
        store: { select: { id: true, name: true, shop_id: true, address: true, phone: true, invoiceSettings: true } },
        billedBy: { select: { id: true, name: true, email: true, role: true } }
      },
      orderBy: { createdAt: 'desc' },
      skip,
      take: limit
    }),
    prisma.repair.count({ where })
  ]);

  const formattedRepairs = repairs.map((r) => {
    let details = {};
    if (r.repairDetails) {
      try { details = JSON.parse(r.repairDetails); } catch {}
    }
    return {
      ...r,
      isInternal: Boolean(details.isInternal),
      productId: details.productId,
      productName: details.productName,
      sku: details.sku,
      tagId: details.tagId,
      metal: details.metal,
      purity: details.purity,
      category: details.category,
      reason: details.reason,
      notes: details.notes || r.notes || '',
      sentBy: details.sentBy,
      receivedBy: details.receivedBy,
      isReceived: Boolean(details.isReceived || r.status === 'delivered'),
      receiveNotes: details.receiveNotes || details.receivedBy?.notes || '',
      items: details.items || [],
      repairBagNumber: details.repairBagNumber || '',
      remarks: details.remarks || r.notes || ''
    };
  });

  res.status(200).json({
    success: true,
    status: 'success',
    results: formattedRepairs.length,
    pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    data: formattedRepairs
  });
});

exports.getMyRepairs = asyncHandler(async (req, res) => {
  const repairs = await prisma.repair.findMany({
    where: { tenantId: req.tenantId, customerId: req.user.id },
    include: {
      store: { select: { id: true, name: true, address: true, phone: true } }
    },
    orderBy: { createdAt: 'desc' }
  });

  const formattedRepairs = repairs.map((r) => {
    let details = {};
    if (r.repairDetails) {
      try { details = JSON.parse(r.repairDetails); } catch {}
    }
    return {
      ...r,
      isInternal: Boolean(details.isInternal),
      items: details.items || [],
      repairBagNumber: details.repairBagNumber || '',
      remarks: details.remarks || r.notes || ''
    };
  });

  res.status(200).json({ status: 'success', results: formattedRepairs.length, data: formattedRepairs });
});

exports.getRepair = asyncHandler(async (req, res, next) => {
  const repair = await prisma.repair.findFirst({
    where: { id: req.params.id, tenantId: req.tenantId },
    include: {
      customer: { select: { id: true, name: true, phone: true, email: true, addresses: true } },
      store: { select: { id: true, name: true, address: true, phone: true, invoiceSettings: true } },
      billedBy: { select: { id: true, name: true } }
    }
  });
  if (!repair) return next(ApiError.notFound('No repair found with that ID'));

  let details = {};
  if (repair.repairDetails) {
    try { details = JSON.parse(repair.repairDetails); } catch {}
  }

  res.status(200).json({
    status: 'success',
    data: {
      ...repair,
      items: details.items || [],
      repairBagNumber: details.repairBagNumber || '',
      remarks: details.remarks || repair.notes || ''
    }
  });
});

exports.updateRepair = asyncHandler(async (req, res, next) => {
  const repairExists = await prisma.repair.findFirst({ where: { id: req.params.id, tenantId: req.tenantId } });
  if (!repairExists) return next(ApiError.notFound('No repair found with that ID'));

  const updateData = {};
  if (req.body.status) updateData.status = req.body.status;
  if (req.body.itemDescription) updateData.itemDescription = req.body.itemDescription;
  if (req.body.repairDetails) updateData.repairDetails = req.body.repairDetails;
  if (req.body.estimatedCost !== undefined) updateData.estimatedCost = Number(req.body.estimatedCost);
  if (req.body.actualCost !== undefined) updateData.actualCost = Number(req.body.actualCost);
  if (req.body.dueDate) updateData.dueDate = new Date(req.body.dueDate);

  const repair = await prisma.repair.update({
    where: { id: repairExists.id },
    data: updateData,
    include: { customer: true, store: true, billedBy: true }
  });

  // Post Repair Service Income double-entry when delivered with non-zero charge (once per ticket)
  const settledAmount = Number(repair.actualCost || req.body.actualCost || 0);
  if (repair.status === 'delivered' && settledAmount > 0 && repairExists.status !== 'delivered') {
    const existingGl = await prisma.accountingEntry.findFirst({
      where: { tenantId: req.tenantId, referenceType: 'Repair', referenceId: repair.id }
    });
    if (!existingGl) {
      const mode = String(req.body.paymentMethod || 'cash').toLowerCase();
      const isCash = mode === 'cash';
      if (isCash && repair.storeId) {
        try {
          const cashbookService = require('../accounting/cashbook.service');
          await cashbookService.updateCashbookOnEventPrisma(repair.storeId, settledAmount, 'cash', 'sale', null);
        } catch {}
      }
      await prisma.accountingEntry.createMany({
        data: [
          {
            tenantId: req.tenantId,
            storeId: repair.storeId || null,
            voucherType: 'RECEIPT',
            voucherNumber: repair.receiptVoucher,
            accountCode: isCash ? '1001_CASH' : '1002_BANK',
            accountName: isCash ? 'Branch Cash in Hand' : 'Branch Bank / Card / UPI',
            debit: settledAmount,
            credit: 0,
            referenceType: 'Repair',
            referenceId: repair.id,
            narration: `Repair charge collected (${repair.receiptVoucher})`,
            createdById: req.user.id
          },
          {
            tenantId: req.tenantId,
            storeId: repair.storeId || null,
            voucherType: 'RECEIPT',
            voucherNumber: repair.receiptVoucher,
            accountCode: '4100_REPAIR_SERVICE',
            accountName: 'Repair & Polishing Service Income',
            debit: 0,
            credit: settledAmount,
            referenceType: 'Repair',
            referenceId: repair.id,
            narration: `Repair service revenue (${repair.receiptVoucher})`,
            createdById: req.user.id
          }
        ]
      });
    }
  }

  res.status(200).json({ status: 'success', data: repair });
});

exports.deleteRepair = asyncHandler(async (req, res, next) => {
  const repairExists = await prisma.repair.findFirst({ where: { id: req.params.id, tenantId: req.tenantId } });
  if (!repairExists) return next(ApiError.notFound('No repair found with that ID'));

  if (repairExists.repairDetails) {
    try {
      const details = JSON.parse(repairExists.repairDetails);
      if (details.isInternal && details.productId && !details.isReceived && repairExists.status !== 'delivered') {
        const product = await prisma.product.findFirst({ where: { id: details.productId, tenantId: req.tenantId } });
        if (product && product.internalState === 'IN_REPAIR') {
          await prisma.product.update({
            where: { id: product.id },
            data: { internalState: 'AVAILABLE' }
          });

          await prisma.audit.create({
            data: {
              tenantId: req.tenantId,
              storeId: repairExists.storeId,
              entityType: 'Product',
              entityId: product.id,
              action: 'INTERNAL_REPAIR_CANCELLED',
              changes: { referenceId: repairExists.receiptVoucher, notes: 'Internal repair removed; restored to AVAILABLE.' },
              performedById: req.user.id
            }
          });
        }
      }
    } catch {}
  }

  await prisma.repair.delete({ where: { id: repairExists.id } });
  res.status(200).json({ status: 'success', message: 'Repair record deleted successfully', data: null });
});

exports.createInternalRepair = asyncHandler(async (req, res, next) => {
  const { productId, reason, notes, estimatedCost } = req.body;
  if (!productId) return next(ApiError.badRequest('Product ID is required for internal stock repair intake.'));
  if (!reason || !reason.trim()) return next(ApiError.badRequest('Repair reason / problem details are required.'));

  const product = await prisma.product.findFirst({
    where: { id: productId, tenantId: req.tenantId },
    include: { metalDetails: true, category: true }
  });
  if (!product) return next(ApiError.notFound('Product not found.'));
  if (product.internalState === 'IN_REPAIR') {
    return next(ApiError.badRequest(`Product "${product.name}" (SKU: ${product.sku}) is already in repair.`));
  }

  const storeId = req.branchId || null;
  const businessSnapshot = await buildBusinessSnapshot({ tenantId: req.tenantId, storeId });
  const receiptVoucher = await resolveRepairVoucher(req.tenantId, storeId, businessSnapshot?.invoicePrefix || req.shopCode);

  const sender = {
    id: req.user.id,
    name: req.user.name || 'Staff Member',
    email: req.user.email || '',
    role: req.user.role || 'staff',
    phone: req.user.phone || '',
    sentAt: new Date().toISOString()
  };

  const repairDetails = JSON.stringify({
    isInternal: true,
    productId: product.id,
    productName: product.name,
    sku: product.sku,
    tagId: product.tagId,
    metal: product.metalDetails?.metalType || 'Gold',
    purity: product.metalDetails?.purity || '',
    category: product.category?.name || '',
    reason: reason.trim(),
    notes: notes || '',
    sentBy: sender
  });

  await prisma.product.update({ where: { id: product.id }, data: { internalState: 'IN_REPAIR' } });

  const newRepair = await prisma.repair.create({
    data: {
      tenantId: req.tenantId,
      receiptVoucher,
      customerId: req.user.id,
      storeId,
      billedById: req.user.id,
      itemDescription: `[Store Stock] ${product.name} (SKU: ${product.sku}) - ${reason.trim()}`,
      repairDetails,
      estimatedCost: estimatedCost ? Number(estimatedCost) : 0,
      status: 'in-progress',
      notes: `Store stock repair: ${reason.trim()}`,
      businessSnapshot
    },
    include: {
      customer: { select: { id: true, name: true, phone: true } },
      billedBy: { select: { id: true, name: true } }
    }
  });

  await prisma.audit.create({
    data: {
      tenantId: req.tenantId,
      storeId,
      entityType: 'Product',
      entityId: product.id,
      action: 'INTERNAL_REPAIR_SENT',
      changes: { referenceId: receiptVoucher, reason: reason.trim() },
      performedById: req.user.id
    }
  });

  res.status(201).json({ status: 'success', message: 'Internal store stock product sent to repair', data: newRepair });
});

exports.receiveInternalRepair = asyncHandler(async (req, res, next) => {
  const { id } = req.params;
  const { notes, actualCost } = req.body;

  const repair = await prisma.repair.findFirst({ where: { id, tenantId: req.tenantId } });
  if (!repair) return next(ApiError.notFound('Repair record not found.'));

  let details = {};
  if (repair.repairDetails) {
    try { details = JSON.parse(repair.repairDetails); } catch {}
  }
  if (details.isReceived || repair.status === 'delivered') {
    return next(ApiError.badRequest('This repair item has already been received back into inventory.'));
  }

  const receiver = {
    id: req.user.id,
    name: req.user.name || 'Staff Member',
    role: req.user.role || 'staff',
    receivedAt: new Date().toISOString(),
    notes: notes || ''
  };
  details.receivedBy = receiver;
  details.isReceived = true;
  details.receiveNotes = notes || '';

  if (details.productId) {
    const product = await prisma.product.findFirst({ where: { id: details.productId, tenantId: req.tenantId } });
    if (product) {
      await prisma.product.update({ where: { id: product.id }, data: { internalState: 'AVAILABLE' } });
      await prisma.audit.create({
        data: {
          tenantId: req.tenantId,
          storeId: repair.storeId,
          entityType: 'Product',
          entityId: product.id,
          action: 'INTERNAL_REPAIR_RECEIVED',
          changes: { referenceId: repair.receiptVoucher, notes: notes || 'Repaired & verified' },
          performedById: req.user.id
        }
      });
    }
  }

  const updatedRepair = await prisma.repair.update({
    where: { id: repair.id },
    data: {
      status: 'delivered',
      repairDetails: JSON.stringify(details),
      actualCost: actualCost != null ? Number(actualCost) : repair.actualCost,
      notes: (repair.notes ? repair.notes + ' | ' : '') + `Received by ${receiver.name} on ${new Date().toLocaleDateString()}`
    },
    include: {
      customer: { select: { id: true, name: true, phone: true } },
      billedBy: { select: { id: true, name: true } }
    }
  });

  res.status(200).json({ status: 'success', message: 'Internal store stock received back into stock', data: updatedRepair });
});

exports.receiveProductFromRepair = asyncHandler(async (req, res) => {
  const { productId } = req.params;
  const { notes, actualCost } = req.body;

  const repair = await prisma.repair.findFirst({
    where: {
      tenantId: req.tenantId,
      repairDetails: { contains: productId },
      status: { notIn: ['delivered', 'cancelled'] }
    },
    orderBy: { createdAt: 'desc' }
  });

  const receiver = {
    id: req.user.id,
    name: req.user.name || 'Staff Member',
    role: req.user.role || 'staff',
    receivedAt: new Date().toISOString(),
    notes: notes || ''
  };

  const product = await prisma.product.findFirst({ where: { id: productId, tenantId: req.tenantId } });
  if (product) {
    await prisma.product.update({ where: { id: product.id }, data: { internalState: 'AVAILABLE' } });
    await prisma.audit.create({
      data: {
        tenantId: req.tenantId,
        storeId: repair?.storeId || null,
        entityType: 'Product',
        entityId: product.id,
        action: 'INTERNAL_REPAIR_RECEIVED',
        changes: { referenceId: repair?.receiptVoucher || 'INTERNAL_REPAIR', notes: notes || 'Good condition' },
        performedById: req.user.id
      }
    });
  }

  let updatedRepair = null;
  if (repair) {
    let details = {};
    if (repair.repairDetails) {
      try { details = JSON.parse(repair.repairDetails); } catch {}
    }
    details.receivedBy = receiver;
    details.isReceived = true;

    updatedRepair = await prisma.repair.update({
      where: { id: repair.id },
      data: {
        status: 'delivered',
        repairDetails: JSON.stringify(details),
        actualCost: actualCost != null ? Number(actualCost) : repair.actualCost,
        notes: (repair.notes ? repair.notes + ' | ' : '') + `Received by ${receiver.name} on ${new Date().toLocaleDateString()}`
      }
    });
  }

  res.status(200).json({ status: 'success', message: 'Product received back into stock successfully', data: updatedRepair });
});
