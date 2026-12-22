const crypto = require('crypto');
const prisma = require('../../config/prisma');
const ApiError = require('../../utils/ApiError');
const { parseDateRangeFilter } = require('../../utils/dateRange');
const { generatePDF, amountToWords } = require('../../utils/pdfService');
const { nextBranchDocumentNumber, buildBusinessSnapshot } = require('../../utils/businessSnapshot');
const inventoryService = require('../product/inventory.service');
const vendorLedgerService = require('../accounting/vendor-ledger.service');
const { toPureGoldGrams } = require('../../utils/purityHelper');

const createPurchaseOrder = async (poData, userId) => {
  const tenantId = poData.tenantId;
  if (!tenantId) throw ApiError.forbidden('Tenant context is required');

  const vendorId = poData.vendorId || poData.vendor;
  const vendor = await prisma.vendor.findFirst({ where: { id: vendorId, tenantId } });
  if (!vendor) throw ApiError.notFound('Vendor not found in your shop');

  const defaultGstRate = poData.gstRate !== undefined ? Number(poData.gstRate) : 0;
  const items = (poData.items || []).map((item) => {
    const qty = Number(item.quantity);
    const unitPrice = Number(item.purchasePrice);
    const lineSub = qty * unitPrice;
    const itemGstRate = item.gstRate !== undefined ? Number(item.gstRate) : defaultGstRate;
    const lineGst = Number(((lineSub * itemGstRate) / 100).toFixed(2));
    return {
      ...item,
      quantity: qty,
      unitPrice,
      gstRate: itemGstRate,
      lineGst,
      totalPrice: Number(lineSub.toFixed(2))
    };
  });

  const subTotal = items.reduce((sum, item) => sum + item.totalPrice, 0);
  const discountAmount = Number(poData.discountAmount || 0);
  const computedGst =
    poData.gstAmount !== undefined
      ? Number(poData.gstAmount)
      : items.reduce((sum, item) => sum + item.lineGst, 0);
  const totalAmount = Number((subTotal - discountAmount + computedGst).toFixed(2));
  const storeId = poData.storeId || null;
  const businessSnapshot = await buildBusinessSnapshot({ tenantId, storeId });

  const finalPoNumber =
    poData.poNumber ||
    (storeId
      ? await nextBranchDocumentNumber({
        tenantId,
        storeId,
        docType: 'PURCHASE_ORDER',
        prefix: `${businessSnapshot?.invoicePrefix || poData.shopCode || 'PO'}-PO`,
        padLength: 4
      })
      : `PO-${Date.now()}-${crypto.randomInt(100, 1000)}`);

  return await prisma.purchaseOrder.create({
    data: {
      tenantId,
      storeId,
      poNumber: finalPoNumber,
      vendorId: vendor.id,
      status: poData.status || 'pending',
      totalAmount,
      gstAmount: computedGst,
      discountAmount,
      qcStatus: poData.qcStatus || 'pending',
      notes: poData.notes,
      businessSnapshot,
      items: {
        create: items.map((item) => ({
          productId: typeof item.product === 'object' ? item.product.id : item.product || null,
          itemName: item.itemName || item.name || 'Unknown Item',
          quantity: item.quantity,
          receivedQty: 0,
          unitPrice: item.unitPrice,
          gstRate: item.gstRate,
          totalPrice: item.totalPrice
        }))
      }
    },
    include: { items: true }
  });
};

const getPurchaseOrders = async (filters = {}, tenantId = null, storeId = null) => {
  const where = { ...(tenantId ? { tenantId } : {}) };
  if (storeId) where.storeId = storeId;
  if (filters.status) where.status = filters.status;
  if (filters.vendor || filters.vendorId) where.vendorId = filters.vendor || filters.vendorId;
  const dateFilter = parseDateRangeFilter(filters.startDate, filters.endDate);
  if (dateFilter) where.createdAt = dateFilter;

  const page = Number(filters.page) || 1;
  const limit = Number(filters.limit) || 10;
  const skip = (page - 1) * limit;

  const [orders, total] = await Promise.all([
    prisma.purchaseOrder.findMany({
      where,
      include: {
        vendor: { select: { id: true, name: true, companyName: true, phone: true, gstNumber: true } },
        store: { include: { invoiceSettings: true } },
        items: { include: { product: { select: { id: true, name: true, sku: true, stock: true } } } }
      },
      orderBy: { createdAt: 'desc' },
      skip,
      take: limit
    }),
    prisma.purchaseOrder.count({ where })
  ]);

  return {
    items: orders,
    total,
    page,
    pages: Math.ceil(total / limit)
  };
};

const getPurchaseOrderById = async (id, tenantId = null) => {
  const po = await prisma.purchaseOrder.findFirst({
    where: { id, ...(tenantId ? { tenantId } : {}) },
    include: {
      vendor: true,
      store: { include: { invoiceSettings: true } },
      items: { include: { product: true } }
    }
  });
  if (!po) throw ApiError.notFound('Purchase Order not found');
  return po;
};

const updatePurchaseOrder = async (id, updateData, tenantId = null, actor = null) => {
  const po = await prisma.purchaseOrder.findFirst({
    where: { id, ...(tenantId ? { tenantId } : {}) },
    include: { items: true }
  });
  if (!po) throw ApiError.notFound('Purchase Order not found');

  if (po.status === 'received' || po.status === 'cancelled') {
    throw ApiError.badRequest(`Cannot update a PO that is already ${po.status}`);
  }

  const isStatusChange =
    updateData.status !== undefined &&
    updateData.status !== null &&
    updateData.status !== '' &&
    updateData.status !== po.status;

  if (isStatusChange) {
    const actorRole = String(actor?.role || '').toLowerCase();
    const isVendorOrStockist = actorRole === 'vendor' || actorRole === 'stockist';
    const assignedVendorId = actor?.vendorId || actor?.id || null;
    const isAssigned = isVendorOrStockist && assignedVendorId && String(assignedVendorId) === String(po.vendorId);

    if (!isAssigned) {
      throw ApiError.forbidden(
        'Only the assigned vendor or stockist can update Purchase Order status. Owners have read-only status access.'
      );
    }
  }

  let totalAmount = Number(po.totalAmount);

  return await prisma.$transaction(async (tx) => {
    if (updateData.items) {
      await tx.purchaseOrderItem.deleteMany({ where: { purchaseOrderId: id } });

      const newItems = updateData.items.map((item) => ({
        purchaseOrderId: id,
        productId: typeof item.product === 'object' ? item.product.id : item.product || null,
        itemName: item.itemName || item.name || 'Unknown Item',
        quantity: Number(item.quantity),
        receivedQty: 0,
        unitPrice: Number(item.purchasePrice),
        gstRate: Number(item.gstRate || 0),
        totalPrice: Number(item.quantity) * Number(item.purchasePrice)
      }));

      await tx.purchaseOrderItem.createMany({ data: newItems });
      totalAmount = newItems.reduce((sum, item) => sum + item.totalPrice, 0);
    }

    const updated = await tx.purchaseOrder.update({
      where: { id },
      data: {
        status: isStatusChange ? updateData.status : po.status,
        notes: updateData.notes !== undefined ? updateData.notes : po.notes,
        totalAmount
      },
      include: { items: true }
    });

    if (isStatusChange && actor?.id && tx.audit) {
      await tx.audit.create({
        data: {
          tenantId: po.tenantId,
          storeId: po.storeId || null,
          entityType: 'PurchaseOrder',
          entityId: po.id,
          action: 'PO_STATUS_UPDATE',
          changes: {
            oldStatus: po.status,
            newStatus: updateData.status,
            updatedByRole: actor.role || null,
            updatedAt: new Date().toISOString()
          },
          performedById: actor.id
        }
      });
    }

    return updated;
  });
};

/**
 * Resolve piece intake descriptors supporting both:
 * 1) Array of per-piece descriptors (from AdminPurchaseOrders UI modal: 1 entry per physical piece)
 * 2) Object map keyed by line index { 0: singlePieceOrArrayOfPieces, 1: ... }
 */
const resolveLinePieces = (po, itemDetails) => {
  const plan = [];

  if (Array.isArray(itemDetails)) {
    const remainingSlots = new Map();
    for (const item of po.items) {
      remainingSlots.set(item.id, Math.max(0, Number(item.quantity) - Number(item.receivedQty || 0)));
    }

    for (let idx = 0; idx < itemDetails.length; idx++) {
      const piece = itemDetails[idx];
      if (!piece) continue;
      let targetItem = null;
      if (piece.purchaseOrderItemId) {
        targetItem = po.items.find((it) => it.id === piece.purchaseOrderItemId);
      } else if (piece.productId) {
        targetItem = po.items.find(
          (it) => it.productId === piece.productId && (remainingSlots.get(it.id) || 0) > 0
        );
      }
      if (!targetItem) {
        targetItem = po.items.find((it) => (remainingSlots.get(it.id) || 0) > 0);
      }
      if (!targetItem) {
        throw ApiError.badRequest(`Received pieces exceed remaining PO quantity at piece index ${idx}`);
      }
      remainingSlots.set(targetItem.id, (remainingSlots.get(targetItem.id) || 0) - 1);

      let entry = plan.find((p) => p.item.id === targetItem.id);
      if (!entry) {
        entry = { item: targetItem, pieces: [] };
        plan.push(entry);
      }
      entry.pieces.push(piece);
    }
    return plan;
  }

  for (let i = 0; i < po.items.length; i++) {
    const item = po.items[i];
    const remaining = Math.max(0, Number(item.quantity) - Number(item.receivedQty || 0));
    if (remaining === 0) continue;

    const raw = itemDetails?.[i] ?? itemDetails?.[item.id];
    if (!raw) continue;

    const pieces = Array.isArray(raw) ? raw : [raw];
    if (pieces.length > remaining) {
      throw ApiError.badRequest(
        `Cannot receive ${pieces.length} piece(s) for "${item.itemName}"; only ${remaining} remaining.`
      );
    }
    plan.push({ item, pieces });
  }

  return plan;
};

/**
 * Supports full and partial PO GRN receiving, mandatory HUID per piece,
 * Purchase QC notes, branch InventoryBalance + StockMovement via inventoryService,
 * VendorLedger credit, and balanced Inventory / Input-GST / AP accounting.
 */
const receivePurchaseOrder = async (id, itemDetails = {}, userId, tenantId = null, options = {}) => {
  if (tenantId) {
    const { assertPeriodUnlocked } = require('../accounting/accounting.service');
    await assertPeriodUnlocked(tenantId, new Date());
  }
  return await prisma.$transaction(async (tx) => {
    const po = await tx.purchaseOrder.findFirst({
      where: { id, ...(tenantId ? { tenantId } : {}) },
      include: { vendor: true, items: true }
    });

    if (!po) throw ApiError.notFound('Purchase Order not found');
    if (!['pending', 'approved', 'partially_received'].includes(po.status)) {
      throw ApiError.badRequest(
        `Only pending, approved, or partially_received POs can be received. Current: ${po.status}`
      );
    }

    const receiptPlan = resolveLinePieces(po, itemDetails);
    if (receiptPlan.length === 0) {
      const firstRemaining = po.items.findIndex((it) => Number(it.quantity) - Number(it.receivedQty || 0) > 0);
      throw ApiError.badRequest(`Unique HUID is required for item at index ${Math.max(0, firstRemaining)}`);
    }

    let batchSubTotal = 0;
    let batchGstTotal = 0;

    for (let planIdx = 0; planIdx < receiptPlan.length; planIdx++) {
      const { item, pieces } = receiptPlan[planIdx];

      let baseProduct = null;
      if (item.productId) {
        baseProduct = await tx.product.findFirst({
          where: { id: item.productId, tenantId: po.tenantId },
          include: { metalDetails: true, stoneDetails: true }
        });
      }
      if (!baseProduct) {
        throw ApiError.badRequest(`Base product template required for item "${item.itemName}"`);
      }

      for (let pIdx = 0; pIdx < pieces.length; pIdx++) {
        const details = pieces[pIdx];
        if (!details || !details.huid || !String(details.huid).trim()) {
          throw ApiError.badRequest(`Unique HUID is required for item "${item.itemName}" piece #${pIdx + 1}`);
        }

        const huidClean = String(details.huid).trim().toUpperCase();
        const existingHuid = await tx.product.findFirst({
          where: { tenantId: po.tenantId, huid: huidClean }
        });
        if (existingHuid) {
          throw ApiError.conflict(`Duplicate HUID "${huidClean}" already exists in your inventory`);
        }

        const tagId = details.tagId || `TAG-${huidClean}`;
        const grossWt = details.grossWeight ? Number(details.grossWeight) : Number(baseProduct.metalDetails?.grossWeight || 0);
        const stoneWt = details.stoneWeight ? Number(details.stoneWeight) : 0;
        const netWt =
          details.netWeight !== undefined && details.netWeight !== null
            ? Number(details.netWeight)
            : Number(Math.max(0, grossWt - stoneWt).toFixed(3));

        const uniqueProduct = await tx.product.create({
          data: {
            tenantId: po.tenantId,
            sku: huidClean,
            tagId,
            huid: huidClean,
            name: baseProduct.name,
            description: baseProduct.description || baseProduct.name,
            categoryId: baseProduct.categoryId,
            shopId: baseProduct.shopId || po.store?.shop_id || null,
            vendorId: po.vendorId,
            price: baseProduct.price,
            purchasePrice: item.unitPrice,
            makingCharges: baseProduct.makingCharges,
            makingChargeType: baseProduct.makingChargeType,
            stoneCharges: baseProduct.stoneCharges,
            wastage: baseProduct.wastage,
            discount: baseProduct.discount,
            finalPrice: baseProduct.finalPrice,
            hsnCode: baseProduct.hsnCode || '7113',
            gstRate: baseProduct.gstRate !== undefined ? baseProduct.gstRate : 3,
            stock: 0,
            status: (options.holdForQc || itemDetails?.holdForQc) ? 'qc_pending' : 'active'
          }
        });

        if (baseProduct.metalDetails) {
          const purityStr = details.testedPurity || baseProduct.metalDetails.purity;
          const fineWeight = toPureGoldGrams(netWt, purityStr);
          await tx.productMetal.create({
            data: {
              productId: uniqueProduct.id,
              metalType: baseProduct.metalDetails.metalType,
              purity: baseProduct.metalDetails.purity,
              testedPurity: details.testedPurity || null,
              grossWeight: grossWt,
              netWeight: netWt,
              fineWeight: Number(fineWeight.toFixed(3))
            }
          });
        }

        if (baseProduct.stoneDetails && baseProduct.stoneDetails.length > 0) {
          for (const stone of baseProduct.stoneDetails) {
            await tx.productStone.create({
              data: {
                productId: uniqueProduct.id,
                stoneType: stone.stoneType,
                synthetic: stone.synthetic,
                shape: stone.shape,
                netWeight: stoneWt || Number(stone.netWeight),
                color: stone.color,
                clarity: stone.clarity,
                carat: stone.carat,
                cut: stone.cut,
                certification: stone.certification,
                rate: stone.rate
              }
            });
          }
        }

        // Sync branch InventoryBalance + StockMovement + Audit via inventoryService
        await inventoryService.updateStock(uniqueProduct.id, 1, {
          type: 'purchase',
          action: 'PO_RECEIVE',
          referenceId: po.id,
          referenceType: 'PurchaseOrder',
          performedBy: userId,
          costImpact: Number(item.unitPrice),
          tenantId: po.tenantId,
          storeId: po.storeId || null,
          preserveStatus: Boolean(options.holdForQc || itemDetails?.holdForQc),
          notes: `Received HUID ${huidClean} via PO ${po.poNumber}`,
          tx
        });

        const lineUnit = Number(item.unitPrice);
        const lineGstRate = Number(item.gstRate || 0);
        batchSubTotal += lineUnit;
        batchGstTotal += Number(((lineUnit * lineGstRate) / 100).toFixed(2));
      }

      const newReceivedQty = Number(item.receivedQty || 0) + pieces.length;
      await tx.purchaseOrderItem.update({
        where: { id: item.id },
        data: { receivedQty: newReceivedQty }
      });
    }

    const totalBatchPayable = Number((batchSubTotal + batchGstTotal).toFixed(2));

    // Update Vendor Payable Ledger via shared vendorLedgerService
    await vendorLedgerService.recordTransaction(
      {
        tenantId: po.tenantId,
        vendorId: po.vendorId,
        type: 'credit',
        amount: totalBatchPayable,
        transactionType: 'purchase',
        referenceId: po.id,
        notes: `Received Stock via PO ${po.poNumber}`,
        performedBy: userId
      },
      tx
    );

    const acctRows = [
      {
        tenantId: po.tenantId,
        storeId: po.storeId || null,
        voucherType: 'PURCHASE',
        voucherNumber: po.poNumber,
        accountCode: '1300_INVENTORY',
        accountName: 'jewellery Stock Inventory',
        debit: Number(batchSubTotal.toFixed(2)),
        credit: 0,
        referenceType: 'PurchaseOrder',
        referenceId: po.id,
        narration: `PO Received ${po.poNumber}`,
        createdById: userId
      }
    ];

    if (batchGstTotal > 0) {
      acctRows.push({
        tenantId: po.tenantId,
        storeId: po.storeId || null,
        voucherType: 'PURCHASE',
        voucherNumber: po.poNumber,
        accountCode: '1400_GST_INPUT',
        accountName: 'GST Input Tax Credit (ITC)',
        debit: Number(batchGstTotal.toFixed(2)),
        credit: 0,
        referenceType: 'PurchaseOrder',
        referenceId: po.id,
        narration: `ITC on PO ${po.poNumber}`,
        createdById: userId
      });
    }

    acctRows.push({
      tenantId: po.tenantId,
      storeId: po.storeId || null,
      voucherType: 'PURCHASE',
      voucherNumber: po.poNumber,
      accountCode: '2001_AP',
      accountName: 'Accounts Payable (Vendor)',
      debit: 0,
      credit: totalBatchPayable,
      referenceType: 'PurchaseOrder',
      referenceId: po.id,
      narration: `PO Payable ${po.poNumber}`,
      createdById: userId
    });

    await tx.accountingEntry.createMany({ data: acctRows });

    // Determine whether all line items are fully received
    const refreshedItems = await tx.purchaseOrderItem.findMany({ where: { purchaseOrderId: po.id } });
    const allReceived = refreshedItems.every((it) => Number(it.receivedQty || 0) >= Number(it.quantity));

    return await tx.purchaseOrder.update({
      where: { id: po.id },
      data: {
        status: allReceived ? 'received' : 'partially_received',
        qcStatus: (options.holdForQc || itemDetails?.holdForQc) ? 'hold' : (options.qcStatus || 'passed'),
        qcNotes: options.qcNotes || po.qcNotes || null
      },
      include: { items: true }
    });
  });
};

/**
 * Process Purchase QC Hold -> Pass (release into active sellable stock) or Fail (mark damaged)
 */
const processPurchaseOrderQC = async (poId, { qcStatus = 'passed', qcNotes = '' }, userId, tenantId = null) => {
  if (!['passed', 'failed', 'hold'].includes(qcStatus)) {
    throw ApiError.badRequest('qcStatus must be passed, failed, or hold');
  }

  return await prisma.$transaction(async (tx) => {
    const po = await tx.purchaseOrder.findFirst({
      where: { id: poId, ...(tenantId ? { tenantId } : {}) }
    });
    if (!po) throw ApiError.notFound('Purchase Order not found');

    const movements = await tx.stockMovement.findMany({
      where: { tenantId: po.tenantId, referenceType: 'PurchaseOrder', referenceId: po.id }
    });
    const productIds = [...new Set(movements.map((m) => m.productId))];

    let updatedPieces = 0;
    if (productIds.length > 0 && qcStatus !== 'hold') {
      const targetStatus = qcStatus === 'passed' ? 'active' : 'damaged';
      const pendingProducts = await tx.product.findMany({
        where: { tenantId: po.tenantId, id: { in: productIds }, status: 'qc_pending' }
      });
      for (const p of pendingProducts) {
        await tx.product.update({
          where: { id: p.id },
          data: { status: targetStatus }
        });
        updatedPieces += 1;
      }
    }

    const updatedPo = await tx.purchaseOrder.update({
      where: { id: po.id },
      data: {
        qcStatus,
        qcNotes: qcNotes || po.qcNotes || null
      },
      include: { items: true }
    });

    if (userId) {
      await tx.audit.create({
        data: {
          tenantId: po.tenantId,
          storeId: po.storeId || null,
          entityType: 'PurchaseOrder',
          entityId: po.id,
          action: 'PO_QC_UPDATE',
          changes: { qcStatus, qcNotes, updatedPieces },
          performedById: userId
        }
      });
    }

    return { purchaseOrder: updatedPo, updatedPieces };
  });
};

/**
 * Purchase Return + Vendor Debit Note (reuses VendorLedger, InventoryService, Invoice DEBIT_NOTE, AccountingEntry)
 */
const createPurchaseReturn = async (poId, returnData, userId, tenantId = null) => {
  const { items = [], reason = 'Defective or rejected jewellery returned to vendor' } = returnData;
  if (!Array.isArray(items) || items.length === 0) {
    throw ApiError.badRequest('At least one product item is required for Purchase Return');
  }

  return await prisma.$transaction(async (tx) => {
    const po = await tx.purchaseOrder.findFirst({
      where: { id: poId, ...(tenantId ? { tenantId } : {}) },
      include: { vendor: true, items: true }
    });
    if (!po) throw ApiError.notFound('Purchase Order not found');
    if (!['received', 'partially_received'].includes(po.status)) {
      throw ApiError.badRequest('Purchase return requires goods to be received first');
    }
    const { assertPeriodUnlocked } = require('../accounting/accounting.service');
    await assertPeriodUnlocked(po.tenantId, new Date());

    const resolvedTenantId = tenantId || po.tenantId;
    const storeId = po.storeId || null;
    const businessSnapshot = po.businessSnapshot || (await buildBusinessSnapshot({ tx, tenantId: resolvedTenantId, storeId }));

    const returnNumber = storeId
      ? await nextBranchDocumentNumber({
        tx,
        tenantId: resolvedTenantId,
        storeId,
        docType: 'PURCHASE_RETURN',
        prefix: `${businessSnapshot?.invoicePrefix || 'PR'}-PR`,
        padLength: 4
      })
      : `PR-${Date.now()}`;

    const debitNoteNumber = storeId
      ? await nextBranchDocumentNumber({
        tx,
        tenantId: resolvedTenantId,
        storeId,
        docType: 'DEBIT_NOTE',
        prefix: `${businessSnapshot?.invoicePrefix || 'DN'}-DN`,
        padLength: 4
      })
      : `DN-${Date.now()}`;

    let subTotal = 0;
    let gstReversal = 0;
    const returnItemsData = [];

    for (const entry of items) {
      const product = await tx.product.findFirst({
        where: { id: entry.productId, tenantId: resolvedTenantId }
      });
      if (!product) throw ApiError.notFound(`Product ${entry.productId} not found in shop inventory`);

      const qty = Number(entry.quantity || 1);
      const unitPrice = Number(entry.unitPrice !== undefined ? entry.unitPrice : product.purchasePrice || 0);
      const gstRate = Number(entry.gstRate !== undefined ? entry.gstRate : product.gstRate || 0);
      const lineSub = Number((unitPrice * qty).toFixed(2));
      const lineGst = Number(((lineSub * gstRate) / 100).toFixed(2));

      subTotal += lineSub;
      gstReversal += lineGst;

      await inventoryService.updateStock(product.id, -qty, {
        type: 'purchase_return',
        action: 'PURCHASE_RETURN',
        referenceId: po.id,
        referenceType: 'PurchaseReturn',
        performedBy: userId,
        tenantId: resolvedTenantId,
        storeId,
        notes: `Returned to vendor via ${debitNoteNumber}: ${entry.reason || reason}`,
        tx
      });

      returnItemsData.push({
        productId: product.id,
        huid: product.huid || null,
        quantity: qty,
        unitPrice,
        gstAmount: lineGst,
        totalAmount: Number((lineSub + lineGst).toFixed(2)),
        reason: entry.reason || reason
      });
    }

    const totalAmount = Number((subTotal + gstReversal).toFixed(2));

    const purchaseReturn = await tx.purchaseReturn.create({
      data: {
        tenantId: resolvedTenantId,
        storeId,
        purchaseOrderId: po.id,
        vendorId: po.vendorId,
        returnNumber,
        debitNoteNumber,
        subTotal,
        gstReversal,
        totalAmount,
        reason,
        performedById: userId,
        businessSnapshot,
        items: { create: returnItemsData }
      },
      include: { items: true }
    });

    await tx.invoice.create({
      data: {
        tenantId: resolvedTenantId,
        storeId,
        invoiceNumber: debitNoteNumber,
        invoiceType: 'DEBIT_NOTE',
        businessSnapshot
      }
    });

    await vendorLedgerService.recordTransaction(
      {
        tenantId: resolvedTenantId,
        vendorId: po.vendorId,
        type: 'debit',
        amount: totalAmount,
        transactionType: 'return',
        referenceId: purchaseReturn.id,
        notes: `Purchase Return ${returnNumber} / Debit Note ${debitNoteNumber}`,
        performedBy: userId
      },
      tx
    );

    const acctRows = [
      {
        tenantId: resolvedTenantId,
        storeId,
        voucherType: 'DEBIT_NOTE',
        voucherNumber: debitNoteNumber,
        accountCode: '2001_AP',
        accountName: 'Accounts Payable (Vendor)',
        debit: totalAmount,
        credit: 0,
        referenceType: 'PurchaseReturn',
        referenceId: purchaseReturn.id,
        narration: `Vendor Debit Note ${debitNoteNumber}`,
        createdById: userId
      },
      {
        tenantId: resolvedTenantId,
        storeId,
        voucherType: 'DEBIT_NOTE',
        voucherNumber: debitNoteNumber,
        accountCode: '1300_INVENTORY',
        accountName: 'jewellery Stock Inventory',
        debit: 0,
        credit: Number(subTotal.toFixed(2)),
        referenceType: 'PurchaseReturn',
        referenceId: purchaseReturn.id,
        narration: `Inventory reversal ${returnNumber}`,
        createdById: userId
      }
    ];
    if (gstReversal > 0) {
      acctRows.push({
        tenantId: resolvedTenantId,
        storeId,
        voucherType: 'DEBIT_NOTE',
        voucherNumber: debitNoteNumber,
        accountCode: '1400_GST_INPUT',
        accountName: 'GST Input Tax Credit (ITC)',
        debit: 0,
        credit: Number(gstReversal.toFixed(2)),
        referenceType: 'PurchaseReturn',
        referenceId: purchaseReturn.id,
        narration: `ITC reversal ${debitNoteNumber}`,
        createdById: userId
      });
    }
    await tx.accountingEntry.createMany({ data: acctRows });

    return purchaseReturn;
  });
};

const listPurchaseReturns = async (tenantId, query = {}) => {
  return await prisma.purchaseReturn.findMany({
    where: {
      tenantId,
      ...(query.vendorId ? { vendorId: query.vendorId } : {}),
      ...(query.storeId ? { storeId: query.storeId } : {})
    },
    include: {
      vendor: { select: { id: true, name: true, phone: true, gstNumber: true } },
      purchaseOrder: { select: { id: true, poNumber: true } },
      items: true
    },
    orderBy: { createdAt: 'desc' }
  });
};

const deletePurchaseOrder = async (id, tenantId = null) => {
  const po = await prisma.purchaseOrder.findFirst({ where: { id, ...(tenantId ? { tenantId } : {}) } });
  if (!po) throw ApiError.notFound('Purchase Order not found');

  if (po.status !== 'pending' && po.status !== 'cancelled') {
    throw ApiError.badRequest(`Cannot delete a Purchase Order that is already ${po.status}`);
  }

  return await prisma.purchaseOrder.delete({ where: { id } });
};

const generatePOPDF = async (po) => {
  const store =
    po.businessSnapshot ||
    (await buildBusinessSnapshot({ tenantId: po.tenantId, storeId: po.storeId })) || {
      businessName: 'jewellery Store',
      address: '',
      city: '',
      state: '',
      pincode: '',
      phone: ''
    };

  return await generatePDF('purchase-order', {
    po,
    store,
    snapshot: store,
    amountInWords: amountToWords(Number(po.totalAmount))
  });
};

module.exports = {
  createPurchaseOrder,
  getPurchaseOrders,
  getPurchaseOrderById,
  updatePurchaseOrder,
  receivePurchaseOrder,
  processPurchaseOrderQC,
  createPurchaseReturn,
  listPurchaseReturns,
  deletePurchaseOrder,
  generatePOPDF
};
