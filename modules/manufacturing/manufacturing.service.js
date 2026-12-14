const prisma = require('../../config/prisma');
const ApiError = require('../../utils/ApiError');
const { nextBranchDocumentNumber, buildBusinessSnapshot } = require('../../utils/businessSnapshot');
const { toPureGoldGrams } = require('../../utils/purityHelper');
const inventoryService = require('../product/inventory.service');
const cashbookService = require('../accounting/cashbook.service');
const { validateAndCheckDuplicateUtr, isNeftOrBankTransfer } = require('../../utils/utrValidator');
const { assertValidBisHuid } = require('../audit/hallmarking.service');

const createKarigar = async (tenantId, payload) => {
  const { name, phone, specialization, defaultWastagePct = 2.0, labourRatePerGram = 0 } = payload;
  if (!name || !phone) throw ApiError.badRequest('Karigar name and phone are required');

  const cleanPhone = String(phone).replace(/\D/g, '').slice(-10);
  const existing = await prisma.karigar.findFirst({ where: { tenantId, phone: cleanPhone } });
  if (existing) throw ApiError.conflict('Karigar with this phone already exists in your shop');

  return await prisma.karigar.create({
    data: {
      tenantId,
      name: String(name).trim(),
      phone: cleanPhone,
      specialization: specialization || null,
      defaultWastagePct: Number(defaultWastagePct),
      labourRatePerGram: Number(labourRatePerGram)
    }
  });
};

const listKarigars = async (tenantId) => {
  return await prisma.karigar.findMany({
    where: { tenantId, isActive: true },
    orderBy: { name: 'asc' }
  });
};

const getKarigarById = async (tenantId, karigarId) => {
  const k = await prisma.karigar.findFirst({
    where: { id: karigarId, tenantId },
    include: { orders: { orderBy: { createdAt: 'desc' }, take: 50 } }
  });
  if (!k) throw ApiError.notFound('Karigar not found in your shop');
  return k;
};

const updateKarigar = async (tenantId, karigarId, payload = {}) => {
  const k = await prisma.karigar.findFirst({ where: { id: karigarId, tenantId } });
  if (!k) throw ApiError.notFound('Karigar not found in your shop');
  const nextPhone = payload.phone ? String(payload.phone).replace(/\D/g, '').slice(-10) : k.phone;
  if (nextPhone !== k.phone) {
    const dup = await prisma.karigar.findFirst({ where: { tenantId, phone: nextPhone, id: { not: k.id } } });
    if (dup) throw ApiError.conflict('Another Karigar already uses this phone number');
  }
  return await prisma.karigar.update({
    where: { id: k.id },
    data: {
      ...(payload.name ? { name: String(payload.name).trim() } : {}),
      phone: nextPhone,
      ...(payload.specialization !== undefined ? { specialization: payload.specialization } : {}),
      ...(payload.defaultWastagePct !== undefined ? { defaultWastagePct: Number(payload.defaultWastagePct) } : {}),
      ...(payload.labourRatePerGram !== undefined ? { labourRatePerGram: Number(payload.labourRatePerGram) } : {}),
      ...(payload.isActive !== undefined ? { isActive: Boolean(payload.isActive) } : {})
    }
  });
};

const deleteKarigar = async (tenantId, karigarId) => {
  const k = await prisma.karigar.findFirst({ where: { id: karigarId, tenantId } });
  if (!k) throw ApiError.notFound('Karigar not found in your shop');
  if (Number(k.metalBalanceGrams || 0) > 0.001 || Number(k.labourBalance || 0) > 0.01) {
    throw ApiError.badRequest('Cannot remove Karigar with unsettled gold balance or pending labour payable');
  }
  const activeOrders = await prisma.manufacturingOrder.count({
    where: { tenantId, karigarId: k.id, status: { notIn: ['completed', 'cancelled'] } }
  });
  if (activeOrders > 0) {
    throw ApiError.badRequest(`Cannot remove Karigar with ${activeOrders} open manufacturing job card(s)`);
  }
  return await prisma.karigar.update({
    where: { id: k.id },
    data: { isActive: false }
  });
};

const createDesignMaster = async (tenantId, payload = {}) => {
  const {
    designCode,
    designName,
    categoryId = null,
    cadFormat = null,
    cadFileUrl = null,
    previewImageUrl = null,
    targetPurity = '22K',
    expectedGrossWeight,
    expectedNetWeight = 0,
    expectedWastagePct = 2.0,
    bomItems = [],
    operationRates = {}
  } = payload;

  if (!designCode || !designName || !expectedGrossWeight) {
    throw ApiError.badRequest('designCode, designName, and expectedGrossWeight are required');
  }
  const allowedCadFormats = ['3DM', 'STL', 'OBJ', 'STEP', 'CAD'];
  const cleanCadFormat = cadFormat ? String(cadFormat).trim().toUpperCase() : null;
  if (cleanCadFormat && !allowedCadFormats.includes(cleanCadFormat)) {
    throw ApiError.badRequest(`Invalid CAD format. Allowed: ${allowedCadFormats.join(', ')}`);
  }

  const cleanCode = String(designCode).trim().toUpperCase();
  const exists = await prisma.designMaster.findFirst({ where: { tenantId, designCode: cleanCode } });
  if (exists) throw ApiError.conflict(`Design code "${cleanCode}" already exists`);

  const bomArr = Array.isArray(bomItems) ? bomItems : [];
  const opObj = operationRates && typeof operationRates === 'object' ? operationRates : {};
  const bomSum = bomArr.reduce((s, item) => s + Number(item.estimatedCost || item.unitCost || 0), 0);
  const opSum = Object.values(opObj).reduce((s, v) => s + Number(v || 0), 0);
  const estimatedTotalCost = Number((bomSum + opSum).toFixed(2));

  return await prisma.designMaster.create({
    data: {
      tenantId,
      designCode: cleanCode,
      designName: String(designName).trim(),
      categoryId,
      cadFormat: cleanCadFormat,
      cadFileUrl,
      previewImageUrl,
      targetPurity,
      expectedGrossWeight: Number(expectedGrossWeight),
      expectedNetWeight: Number(expectedNetWeight || expectedGrossWeight),
      expectedWastagePct: Number(expectedWastagePct),
      bomItems: bomArr,
      operationRates: opObj,
      estimatedTotalCost
    }
  });
};

const listDesignMasters = async (tenantId) => {
  return await prisma.designMaster.findMany({
    where: { tenantId, isActive: true },
    orderBy: { createdAt: 'desc' }
  });
};

const updateDesignMaster = async (tenantId, id, payload = {}) => {
  const d = await prisma.designMaster.findFirst({ where: { id, tenantId } });
  if (!d) throw ApiError.notFound('DesignMaster not found');
  return await prisma.designMaster.update({
    where: { id: d.id },
    data: {
      ...(payload.designName ? { designName: String(payload.designName).trim() } : {}),
      ...(payload.cadFormat !== undefined ? { cadFormat: payload.cadFormat ? String(payload.cadFormat).trim().toUpperCase() : null } : {}),
      ...(payload.cadFileUrl !== undefined ? { cadFileUrl: payload.cadFileUrl } : {}),
      ...(payload.targetPurity !== undefined ? { targetPurity: payload.targetPurity } : {}),
      ...(payload.expectedGrossWeight !== undefined ? { expectedGrossWeight: Number(payload.expectedGrossWeight) } : {}),
      ...(payload.expectedNetWeight !== undefined ? { expectedNetWeight: Number(payload.expectedNetWeight) } : {}),
      ...(payload.expectedWastagePct !== undefined ? { expectedWastagePct: Number(payload.expectedWastagePct) } : {}),
      ...(payload.bomItems !== undefined ? { bomItems: payload.bomItems } : {}),
      ...(payload.operationRates !== undefined ? { operationRates: payload.operationRates } : {}),
      ...(payload.isActive !== undefined ? { isActive: Boolean(payload.isActive) } : {})
    }
  });
};

const deleteDesignMaster = async (tenantId, id) => {
  const d = await prisma.designMaster.findFirst({ where: { id, tenantId } });
  if (!d) throw ApiError.notFound('DesignMaster not found');
  return await prisma.designMaster.update({ where: { id: d.id }, data: { isActive: false } });
};

const createJobCard = async (tenantId, storeId, payload, userId) => {
  let {
    karigarId,
    designMasterId = null,
    designName,
    categoryId = null,
    targetPurity = '22K',
    expectedGrossWeight,
    expectedWastagePct,
    operationCosts = null,
    notes = ''
  } = payload;

  if (!storeId) throw ApiError.badRequest('Branch / Store ID is required');

  let design = null;
  if (designMasterId && prisma.designMaster) {
    design = await prisma.designMaster.findFirst({ where: { id: designMasterId, tenantId } });
    if (!design) throw ApiError.notFound('Referenced DesignMaster not found in your shop');
    designName = designName || `${design.designCode} — ${design.designName}`;
    categoryId = categoryId || design.categoryId;
    targetPurity = payload.targetPurity || design.targetPurity || '22K';
    expectedGrossWeight = expectedGrossWeight || Number(design.expectedGrossWeight);
    if (expectedWastagePct === undefined) expectedWastagePct = Number(design.expectedWastagePct || 2);
  }

  if (!karigarId || !designName || !expectedGrossWeight) {
    throw ApiError.badRequest('karigarId, designName, and expectedGrossWeight are required');
  }

  const [store, karigar] = await Promise.all([
    prisma.store.findFirst({ where: { id: storeId, tenantId } }),
    prisma.karigar.findFirst({ where: { id: karigarId, tenantId } })
  ]);
  if (!store) throw ApiError.forbidden('Branch not found in your shop');
  if (!karigar) throw ApiError.notFound('Karigar not found in your shop');

  const jobCardNumber = await nextBranchDocumentNumber({
    tenantId,
    storeId: store.id,
    docType: 'MANUFACTURING',
    prefix: `${store.shop_id}-MFO`,
    padLength: 4
  });

  return await prisma.manufacturingOrder.create({
    data: {
      tenantId,
      storeId: store.id,
      karigarId: karigar.id,
      designMasterId: design ? design.id : null,
      jobCardNumber,
      designName,
      categoryId,
      targetPurity,
      expectedGrossWeight: Number(expectedGrossWeight),
      expectedWastagePct: expectedWastagePct !== undefined ? Number(expectedWastagePct) : Number(karigar.defaultWastagePct || 2),
      operationCosts: operationCosts || {},
      status: 'issued',
      notes,
      createdById: userId
    },
    include: { karigar: true, logs: true }
  });
};

const issueMaterials = async (tenantId, orderId, payload, userId) => {
  const { metalGrams = 0, metalPurity, stoneCarats = 0, materialName = 'Raw Gold', notes = '' } = payload;
  if (Number(metalGrams) <= 0 && Number(stoneCarats) <= 0) {
    throw ApiError.badRequest('Positive metalGrams or stoneCarats must be issued');
  }

  return await prisma.$transaction(async (tx) => {
    const mfo = await tx.manufacturingOrder.findFirst({
      where: { id: orderId, tenantId },
      include: { karigar: true }
    });
    if (!mfo) throw ApiError.notFound('Manufacturing Job Card not found');
    if (['completed', 'cancelled'].includes(mfo.status)) {
      throw ApiError.badRequest(`Cannot issue materials to job card in "${mfo.status}" status`);
    }
    const { assertPeriodUnlocked } = require('../accounting/accounting.service');
    await assertPeriodUnlocked(tx, tenantId, new Date());

    const purityUsed = metalPurity || mfo.targetPurity;
    const fineIssued = Number(toPureGoldGrams(Number(metalGrams), purityUsed).toFixed(3));

    let wipMetalValue = 0;
    if (Number(metalGrams) > 0) {
      if (tx.rawMetalStock && mfo.storeId) {
        const rawPool = await tx.rawMetalStock.findFirst({
          where: {
            tenantId,
            storeId: mfo.storeId,
            metalType: { equals: 'Gold', mode: 'insensitive' },
            purity: { equals: purityUsed, mode: 'insensitive' }
          }
        });
        if (rawPool) {
          if (Number(rawPool.balanceGrams) < Number(metalGrams)) {
            throw ApiError.badRequest(`Insufficient raw metal stock (${rawPool.balanceGrams}g available vs ${metalGrams}g requested)`);
          }
          wipMetalValue = Number((Number(metalGrams) * Number(rawPool.avgCostPerGram || 0)).toFixed(2));
          await tx.rawMetalStock.update({
            where: { id: rawPool.id },
            data: { balanceGrams: Number((Number(rawPool.balanceGrams) - Number(metalGrams)).toFixed(3)) }
          });
        }
      }

      await tx.manufacturingMaterialLog.create({
        data: {
          manufacturingOrderId: mfo.id,
          type: 'metal_issue',
          materialName,
          purity: purityUsed,
          weightGrams: Number(metalGrams),
          stoneCarats: 0,
          amount: wipMetalValue,
          notes,
          performedById: userId
        }
      });

      if (wipMetalValue > 0 && tx.accountingEntry) {
        await tx.accountingEntry.createMany({
          data: [
            {
              tenantId,
              storeId: mfo.storeId,
              voucherType: 'JOURNAL',
              voucherNumber: mfo.jobCardNumber,
              accountCode: '1320_WIP_MANUFACTURING',
              accountName: 'Work-In-Progress Manufacturing Inventory',
              debit: wipMetalValue,
              credit: 0,
              referenceType: 'ManufacturingOrder',
              referenceId: mfo.id,
              narration: `Raw ${purityUsed} metal (${metalGrams}g) issued to Karigar ${mfo.karigar.name}`,
              createdById: userId
            },
            {
              tenantId,
              storeId: mfo.storeId,
              voucherType: 'JOURNAL',
              voucherNumber: mfo.jobCardNumber,
              accountCode: '1300_INVENTORY',
              accountName: 'Raw Bullion & Metal Inventory',
              debit: 0,
              credit: wipMetalValue,
              referenceType: 'ManufacturingOrder',
              referenceId: mfo.id,
              narration: `Raw ${purityUsed} metal transferred to WIP (${mfo.jobCardNumber})`,
              createdById: userId
            }
          ]
        });
      }

      await tx.karigar.update({
        where: { id: mfo.karigarId },
        data: {
          metalBalanceGrams: Number((Number(mfo.karigar.metalBalanceGrams || 0) + fineIssued).toFixed(3))
        }
      });
    }

    if (Number(stoneCarats) > 0) {
      await tx.manufacturingMaterialLog.create({
        data: {
          manufacturingOrderId: mfo.id,
          type: 'stone_issue',
          materialName: payload.stoneName || 'Loose Diamonds/Stones',
          weightGrams: Number((Number(stoneCarats) * 0.2).toFixed(3)),
          stoneCarats: Number(stoneCarats),
          notes,
          performedById: userId
        }
      });
    }

    return await tx.manufacturingOrder.update({
      where: { id: mfo.id },
      data: {
        issuedMetalGrams: Number((Number(mfo.issuedMetalGrams || 0) + Number(metalGrams)).toFixed(3)),
        issuedStoneCarats: Number((Number(mfo.issuedStoneCarats || 0) + Number(stoneCarats)).toFixed(3)),
        status: 'in_progress'
      },
      include: { karigar: true, logs: true }
    });
  });
};

/**
 * Receive finished jewellery from Karigar, validate wastage tolerance, credit labour payable & mint tagged SKU
 */
const receiveFinishedGoods = async (tenantId, orderId, payload, userId) => {
  const {
    receivedNetGrams,
    scrapReturnedGrams = 0,
    huid = null,
    tagId = null,
    sku = null,
    productName = null,
    labourCharge,
    sellingPrice = 0,
    approveExcessWastage = false,
    notes = ''
  } = payload;

  if (!receivedNetGrams || Number(receivedNetGrams) <= 0) {
    throw ApiError.badRequest('Positive receivedNetGrams is required');
  }
  const { assertPeriodUnlocked } = require('../accounting/accounting.service');
  await assertPeriodUnlocked(tenantId, new Date());

  return await prisma.$transaction(async (tx) => {
    const mfo = await tx.manufacturingOrder.findFirst({
      where: { id: orderId, tenantId },
      include: { karigar: true }
    });
    if (!mfo) throw ApiError.notFound('Manufacturing Job Card not found');
    if (['completed', 'cancelled'].includes(mfo.status)) {
      throw ApiError.badRequest(`Job card is already ${mfo.status}`);
    }

    const netReceived = Number(receivedNetGrams);
    const scrap = Number(scrapReturnedGrams || 0);
    const issued = Number(mfo.issuedMetalGrams || 0);
    const actualWastageGrams = Number(Math.max(0, issued - netReceived - scrap).toFixed(3));
    const maxAllowedWastage = Number(((issued * Number(mfo.expectedWastagePct || 0)) / 100).toFixed(3));

    if (issued > 0 && actualWastageGrams > maxAllowedWastage + 0.005 && !approveExcessWastage) {
      throw ApiError.badRequest(
        `Excess wastage alert: actual wastage (${actualWastageGrams}g) exceeds allowed ${maxAllowedWastage}g (${mfo.expectedWastagePct}%). Manager approval required.`
      );
    }

    const computedLabour =
      labourCharge !== undefined
        ? Number(labourCharge)
        : Number((netReceived * Number(mfo.karigar.labourRatePerGram || 0)).toFixed(2));

    await tx.manufacturingMaterialLog.create({
      data: {
        manufacturingOrderId: mfo.id,
        type: 'finished_receipt',
        materialName: productName || mfo.designName,
        purity: mfo.targetPurity,
        weightGrams: netReceived,
        amount: computedLabour,
        notes: `${notes} | Actual wastage: ${actualWastageGrams}g`,
        performedById: userId
      }
    });

    const cleanHuid = huid ? assertValidBisHuid(huid, 'Gold') : null;
    if (scrap > 0) {
      await tx.manufacturingMaterialLog.create({
        data: {
          manufacturingOrderId: mfo.id,
          type: 'scrap_return',
          materialName: 'Scrap / Dust Returned',
          purity: mfo.targetPurity,
          weightGrams: scrap,
          performedById: userId
        }
      });
      if (tx.rawMetalStock && mfo.storeId) {
        const scrapPool = await tx.rawMetalStock.findFirst({
          where: { tenantId, storeId: mfo.storeId, purity: { equals: mfo.targetPurity, mode: 'insensitive' } }
        });
        if (scrapPool) {
          await tx.rawMetalStock.update({
            where: { id: scrapPool.id },
            data: { balanceGrams: Number((Number(scrapPool.balanceGrams || 0) + scrap).toFixed(3)) }
          });
        }
      }
    }

    // Deduct accounted fine gold (received + scrap + approved wastage) from karigar metal balance
    const fineSettled = Number(toPureGoldGrams(netReceived + scrap + actualWastageGrams, mfo.targetPurity).toFixed(3));
    await tx.karigar.update({
      where: { id: mfo.karigarId },
      data: {
        metalBalanceGrams: Number(Math.max(0, Number(mfo.karigar.metalBalanceGrams || 0) - fineSettled).toFixed(3)),
        labourBalance: Number((Number(mfo.karigar.labourBalance || 0) + computedLabour).toFixed(2))
      }
    });

    const issueLogs = tx.manufacturingMaterialLog
      ? await tx.manufacturingMaterialLog.findMany({ where: { manufacturingOrderId: mfo.id, type: 'metal_issue' } })
      : [];
    const totalWipMetalValue = Number(issueLogs.reduce((s, l) => s + Number(l.amount || 0), 0).toFixed(2));
    const priorOpCost = Number(mfo.labourCharge || 0);
    const finishedUnitCost = Number((totalWipMetalValue + priorOpCost + computedLabour).toFixed(2));

    // Optional finished Product SKU intake if categoryId + SKU/HUID provided
    let finishedProductId = null;
    const category = mfo.categoryId
      ? await tx.category.findFirst({ where: { id: mfo.categoryId, tenantId } })
      : await tx.category.findFirst({ where: { tenantId } });

    if (category) {
      const store = await tx.store.findFirst({ where: { id: mfo.storeId, tenantId } });
      const resolvedSku = sku || cleanHuid || `${mfo.jobCardNumber}-FIN`;
      const stoneGrams = Number((Number(mfo.issuedStoneCarats || 0) * 0.2).toFixed(3));
      const prod = await tx.product.create({
        data: {
          tenantId,
          sku: resolvedSku,
          tagId: tagId || `TAG-${resolvedSku}`,
          huid: cleanHuid,
          name: productName || mfo.designName,
          description: `Manufactured via Job Card ${mfo.jobCardNumber}`,
          categoryId: category.id,
          shopId: store?.shop_id || null,
          price: Number(sellingPrice || finishedUnitCost),
          purchasePrice: finishedUnitCost,
          makingCharges: Number((priorOpCost + computedLabour).toFixed(2)),
          makingChargeType: 'fixed',
          wastage: Number(mfo.expectedWastagePct || 0),
          finalPrice: Number(sellingPrice || finishedUnitCost),
          stock: 0,
          status: 'active'
        }
      });

      await tx.productMetal.create({
        data: {
          productId: prod.id,
          metalType: 'Gold',
          purity: mfo.targetPurity,
          grossWeight: Number((netReceived + stoneGrams).toFixed(3)),
          netWeight: netReceived,
          fineWeight: Number(toPureGoldGrams(netReceived, mfo.targetPurity).toFixed(3))
        }
      });

      await inventoryService.updateStock(prod.id, 1, {
        type: 'purchase',
        action: 'MANUFACTURING_RECEIPT',
        referenceId: mfo.id,
        referenceType: 'ManufacturingOrder',
        performedBy: userId,
        costImpact: finishedUnitCost,
        tenantId,
        storeId: mfo.storeId,
        notes: `Finished goods from Karigar Job Card ${mfo.jobCardNumber}`,
        tx
      });
      finishedProductId = prod.id;
    }

    const totalWipClear = Number((totalWipMetalValue + priorOpCost).toFixed(2));
    if (totalWipClear > 0 && tx.accountingEntry) {
      await tx.accountingEntry.createMany({
        data: [
          {
            tenantId,
            storeId: mfo.storeId,
            voucherType: 'JOURNAL',
            voucherNumber: mfo.jobCardNumber,
            accountCode: '1300_INVENTORY',
            accountName: 'Finished jewellery Inventory',
            debit: totalWipClear,
            credit: 0,
            referenceType: 'ManufacturingOrder',
            referenceId: mfo.id,
            narration: `WIP metal & operations capitalized into finished goods (${mfo.jobCardNumber})`,
            createdById: userId
          },
          {
            tenantId,
            storeId: mfo.storeId,
            voucherType: 'JOURNAL',
            voucherNumber: mfo.jobCardNumber,
            accountCode: '1320_WIP_MANUFACTURING',
            accountName: 'Work-In-Progress Manufacturing Inventory',
            debit: 0,
            credit: totalWipClear,
            referenceType: 'ManufacturingOrder',
            referenceId: mfo.id,
            narration: `Clear WIP metal & operations on job completion (${mfo.jobCardNumber})`,
            createdById: userId
          }
        ]
      });
    }

    if (computedLabour > 0) {
      await tx.accountingEntry.createMany({
        data: [
          {
            tenantId,
            storeId: mfo.storeId,
            voucherType: 'JOURNAL',
            voucherNumber: mfo.jobCardNumber,
            accountCode: '1300_INVENTORY',
            accountName: 'Finished jewellery Inventory (Karigar Labour)',
            debit: computedLabour,
            credit: 0,
            referenceType: 'ManufacturingOrder',
            referenceId: mfo.id,
            narration: `Capitalize labour payable to ${mfo.karigar.name} (${mfo.jobCardNumber})`,
            createdById: userId
          },
          {
            tenantId,
            storeId: mfo.storeId,
            voucherType: 'JOURNAL',
            voucherNumber: mfo.jobCardNumber,
            accountCode: '2002_KARIGAR_AP',
            accountName: 'Karigar Labour Payable',
            debit: 0,
            credit: computedLabour,
            referenceType: 'ManufacturingOrder',
            referenceId: mfo.id,
            narration: `Labour payable for ${mfo.jobCardNumber}`,
            createdById: userId
          }
        ]
      });
    }

    return await tx.manufacturingOrder.update({
      where: { id: mfo.id },
      data: {
        receivedNetGrams: netReceived,
        actualWastageGrams,
        excessWastageApproved: Boolean(approveExcessWastage),
        labourCharge: Number((priorOpCost + computedLabour).toFixed(2)),
        finishedProductId,
        status: 'completed',
        completedAt: new Date()
      },
      include: { karigar: true, logs: true }
    });
  });
};

const payKarigarLabour = async (tenantId, storeId, karigarId, payload, userId) => {
  const { amount, paymentMethod = 'cash', utrNumber = null, notes = '' } = payload;
  const numericAmount = Number(amount);
  if (!numericAmount || numericAmount <= 0) throw ApiError.badRequest('Positive payout amount is required');

  return await prisma.$transaction(async (tx) => {
    const karigar = await tx.karigar.findFirst({ where: { id: karigarId, tenantId } });
    if (!karigar) throw ApiError.notFound('Karigar not found in your shop');
    const { assertPeriodUnlocked } = require('../accounting/accounting.service');
    await assertPeriodUnlocked(tx, tenantId, new Date());

    const method = String(paymentMethod).toLowerCase();
    let finalNotes = notes || `Labour payout to ${karigar.name}`;
    if (isNeftOrBankTransfer(method)) {
      const cleanUtr = await validateAndCheckDuplicateUtr(tx, utrNumber, method.toUpperCase(), tenantId);
      finalNotes += ` | UTR:${cleanUtr}`;
    }

    const updated = await tx.karigar.update({
      where: { id: karigar.id },
      data: {
        labourBalance: Number((Number(karigar.labourBalance || 0) - numericAmount).toFixed(2))
      }
    });

    if (storeId && method === 'cash' && cashbookService.updateCashbookOnEventPrisma) {
      await cashbookService.updateCashbookOnEventPrisma(storeId, numericAmount, 'cash', 'vendor_payment', tx);
    }

    const voucherNumber = `KPAY-${Date.now()}`;
    await tx.accountingEntry.createMany({
      data: [
        {
          tenantId,
          storeId,
          voucherType: 'PAYMENT',
          voucherNumber,
          accountCode: '2002_KARIGAR_AP',
          accountName: 'Karigar Labour Payable',
          debit: numericAmount,
          credit: 0,
          referenceType: 'Karigar',
          referenceId: karigar.id,
          narration: finalNotes,
          createdById: userId
        },
        {
          tenantId,
          storeId,
          voucherType: 'PAYMENT',
          voucherNumber,
          accountCode: method === 'cash' ? '1001_CASH' : '1002_BANK',
          accountName: method === 'cash' ? 'Branch Cash in Hand' : 'Branch Bank Account',
          debit: 0,
          credit: numericAmount,
          referenceType: 'Karigar',
          referenceId: karigar.id,
          narration: finalNotes,
          createdById: userId
        }
      ]
    });

    return updated;
  });
};

const listJobCards = async (tenantId, storeId = null, status = null) => {
  return await prisma.manufacturingOrder.findMany({
    where: {
      tenantId,
      ...(storeId ? { storeId } : {}),
      ...(status ? { status } : {})
    },
    include: { karigar: true, logs: true },
    orderBy: { createdAt: 'desc' }
  });
};

const getJobCardById = async (tenantId, orderId) => {
  const mfo = await prisma.manufacturingOrder.findFirst({
    where: { id: orderId, tenantId },
    include: { karigar: true, logs: true }
  });
  if (!mfo) throw ApiError.notFound('Manufacturing Job Card not found');
  return mfo;
};

const updateJobCard = async (tenantId, orderId, payload = {}) => {
  const mfo = await prisma.manufacturingOrder.findFirst({ where: { id: orderId, tenantId } });
  if (!mfo) throw ApiError.notFound('Manufacturing Job Card not found');
  if (['completed', 'cancelled'].includes(mfo.status)) {
    throw ApiError.badRequest(`Cannot edit a ${mfo.status} job card`);
  }
  return await prisma.manufacturingOrder.update({
    where: { id: mfo.id },
    data: {
      ...(payload.designName ? { designName: payload.designName } : {}),
      ...(payload.expectedGrossWeight !== undefined ? { expectedGrossWeight: Number(payload.expectedGrossWeight) } : {}),
      ...(payload.expectedWastagePct !== undefined ? { expectedWastagePct: Number(payload.expectedWastagePct) } : {}),
      ...(payload.notes !== undefined ? { notes: payload.notes } : {})
    },
    include: { karigar: true, logs: true }
  });
};

const cancelJobCard = async (tenantId, orderId, reason = 'Cancelled by manager', userId) => {
  return await prisma.$transaction(async (tx) => {
    const mfo = await tx.manufacturingOrder.findFirst({
      where: { id: orderId, tenantId },
      include: { karigar: true }
    });
    if (!mfo) throw ApiError.notFound('Manufacturing Job Card not found');
    if (mfo.status === 'completed') throw ApiError.badRequest('Completed job card cannot be cancelled');
    if (mfo.status === 'cancelled') throw ApiError.badRequest('Job card is already cancelled');
    const { assertPeriodUnlocked } = require('../accounting/accounting.service');
    await assertPeriodUnlocked(tx, tenantId, new Date());

    const issuedGrams = Number(mfo.issuedMetalGrams || 0);
    if (issuedGrams > 0) {
      const fineReturn = Number(toPureGoldGrams(issuedGrams, mfo.targetPurity).toFixed(3));
      const pool = await tx.rawMetalStock.findFirst({
        where: { tenantId, storeId: mfo.storeId, purity: mfo.targetPurity }
      });
      if (pool) {
        await tx.rawMetalStock.update({
          where: { id: pool.id },
          data: { balanceGrams: Number((Number(pool.balanceGrams || 0) + issuedGrams).toFixed(3)) }
        });
      }
      await tx.karigar.update({
        where: { id: mfo.karigarId },
        data: {
          metalBalanceGrams: Number(Math.max(0, Number(mfo.karigar?.metalBalanceGrams || 0) - fineReturn).toFixed(3))
        }
      });
      await tx.manufacturingMaterialLog.create({
        data: {
          manufacturingOrderId: mfo.id,
          type: 'scrap_return',
          materialName: 'Cancelled Job Card Metal Return',
          purity: mfo.targetPurity,
          weightGrams: issuedGrams,
          notes: reason,
          performedById: userId
        }
      });
      const issuedLogs = tx.manufacturingMaterialLog
        ? await tx.manufacturingMaterialLog.findMany({ where: { manufacturingOrderId: mfo.id, type: 'metal_issue' } })
        : [];
      const wipReturnValue = Number(issuedLogs.reduce((s, l) => s + Number(l.amount || 0), 0).toFixed(2));
      if (wipReturnValue > 0 && tx.accountingEntry) {
        await tx.accountingEntry.createMany({
          data: [
            {
              tenantId,
              storeId: mfo.storeId,
              voucherType: 'JOURNAL',
              voucherNumber: mfo.jobCardNumber,
              accountCode: '1300_INVENTORY',
              accountName: 'Raw Bullion & Metal Inventory',
              debit: wipReturnValue,
              credit: 0,
              referenceType: 'ManufacturingOrder',
              referenceId: mfo.id,
              narration: `Returned WIP metal on Job Card cancel (${mfo.jobCardNumber})`,
              createdById: userId
            },
            {
              tenantId,
              storeId: mfo.storeId,
              voucherType: 'JOURNAL',
              voucherNumber: mfo.jobCardNumber,
              accountCode: '1320_WIP_MANUFACTURING',
              accountName: 'Work-In-Progress Manufacturing Inventory',
              debit: 0,
              credit: wipReturnValue,
              referenceType: 'ManufacturingOrder',
              referenceId: mfo.id,
              narration: `Reverse WIP on Job Card cancel (${mfo.jobCardNumber})`,
              createdById: userId
            }
          ]
        });
      }
    }

    return await tx.manufacturingOrder.update({
      where: { id: mfo.id },
      data: { status: 'cancelled', notes: `${mfo.notes ? mfo.notes + ' | ' : ''}Cancelled: ${reason}` },
      include: { karigar: true, logs: true }
    });
  });
};

const MANUFACTURING_STAGES = ['design', 'casting', 'filing', 'stone_setting', 'polishing', 'qc', 'completed'];

const advanceManufacturingStage = async (tenantId, orderId, { stage, notes = '' }, userId) => {
  if (!MANUFACTURING_STAGES.includes(stage)) {
    throw ApiError.badRequest(`Invalid manufacturing stage. Allowed: ${MANUFACTURING_STAGES.join(', ')}`);
  }

  return await prisma.$transaction(async (tx) => {
    const mfo = await tx.manufacturingOrder.findFirst({ where: { id: orderId, tenantId } });
    if (!mfo) throw ApiError.notFound('Manufacturing Job Card not found');
    if (mfo.status === 'cancelled') throw ApiError.badRequest('Cancelled job card cannot change stage');

    const nextStatus = stage === 'qc' ? 'qc_pending' : stage === 'completed' ? 'completed' : 'in_progress';
    await tx.manufacturingMaterialLog.create({
      data: {
        manufacturingOrderId: mfo.id,
        type: 'stage_transition',
        materialName: `Stage -> ${stage}`,
        purity: mfo.targetPurity,
        notes: notes || `Moved from ${mfo.currentStage || 'design'} to ${stage}`,
        performedById: userId
      }
    });

    return await tx.manufacturingOrder.update({
      where: { id: mfo.id },
      data: { currentStage: stage, status: nextStatus },
      include: { karigar: true, logs: true }
    });
  });
};

const transferJobCardKarigar = async (tenantId, orderId, payload = {}, userId) => {
  const { toKarigarId, transferGrams, stage = null, notes = '' } = payload;
  if (!toKarigarId) throw ApiError.badRequest('toKarigarId is required');

  return await prisma.$transaction(async (tx) => {
    const mfo = await tx.manufacturingOrder.findFirst({
      where: { id: orderId, tenantId },
      include: { karigar: true }
    });
    if (!mfo) throw ApiError.notFound('Manufacturing Job Card not found');
    if (['completed', 'cancelled'].includes(mfo.status)) {
      throw ApiError.badRequest(`Cannot transfer job card in "${mfo.status}" status`);
    }
    if (mfo.karigarId === toKarigarId) {
      throw ApiError.badRequest('Destination Karigar must differ from current Karigar');
    }

    const toKarigar = await tx.karigar.findFirst({ where: { id: toKarigarId, tenantId, isActive: true } });
    if (!toKarigar) throw ApiError.notFound('Target Karigar not found or inactive');

    const wtGrams = transferGrams !== undefined ? Number(transferGrams) : Number(mfo.issuedMetalGrams || 0);
    if (wtGrams < 0) throw ApiError.badRequest('transferGrams cannot be negative');

    if (wtGrams > 0) {
      const fineTransfer = Number(toPureGoldGrams(wtGrams, mfo.targetPurity).toFixed(3));
      await tx.karigar.update({
        where: { id: mfo.karigarId },
        data: { metalBalanceGrams: Number(Math.max(0, Number(mfo.karigar.metalBalanceGrams || 0) - fineTransfer).toFixed(3)) }
      });
      await tx.karigar.update({
        where: { id: toKarigar.id },
        data: { metalBalanceGrams: Number((Number(toKarigar.metalBalanceGrams || 0) + fineTransfer).toFixed(3)) }
      });
    }

    const nextStage = stage && MANUFACTURING_STAGES.includes(stage) ? stage : mfo.currentStage;
    await tx.manufacturingMaterialLog.create({
      data: {
        manufacturingOrderId: mfo.id,
        type: 'karigar_transfer',
        materialName: `Transfer: ${mfo.karigar?.name || mfo.karigarId} -> ${toKarigar.name}`,
        purity: mfo.targetPurity,
        weightGrams: wtGrams,
        notes: notes || `Multi-karigar stage handoff (${nextStage})`,
        performedById: userId
      }
    });

    return await tx.manufacturingOrder.update({
      where: { id: mfo.id },
      data: {
        karigarId: toKarigar.id,
        currentStage: nextStage,
        status: mfo.status === 'issued' ? 'in_progress' : mfo.status
      },
      include: { karigar: true, logs: true }
    });
  });
};

const recordOperationCost = async (tenantId, orderId, { stage, operationName, amount, notes = '' }, userId) => {
  const numAmt = Number(amount);
  if (!numAmt || numAmt <= 0) throw ApiError.badRequest('Positive operation cost amount is required');

  return await prisma.$transaction(async (tx) => {
    const mfo = await tx.manufacturingOrder.findFirst({
      where: { id: orderId, tenantId },
      include: { karigar: true }
    });
    if (!mfo) throw ApiError.notFound('Manufacturing Job Card not found');
    if (mfo.status === 'cancelled') throw ApiError.badRequest('Cannot post operation cost on cancelled job card');

    const opKey = stage || operationName || mfo.currentStage || 'casting';
    const existingOps = mfo.operationCosts && typeof mfo.operationCosts === 'object' ? { ...mfo.operationCosts } : {};
    existingOps[opKey] = Number((Number(existingOps[opKey] || 0) + numAmt).toFixed(2));

    await tx.manufacturingMaterialLog.create({
      data: {
        manufacturingOrderId: mfo.id,
        type: 'operation_cost',
        materialName: `Operation: ${opKey}`,
        purity: mfo.targetPurity,
        amount: numAmt,
        notes,
        performedById: userId
      }
    });

    await tx.karigar.update({
      where: { id: mfo.karigarId },
      data: { labourBalance: Number((Number(mfo.karigar?.labourBalance || 0) + numAmt).toFixed(2)) }
    });

    if (tx.accountingEntry) {
      await tx.accountingEntry.createMany({
        data: [
          {
            tenantId,
            storeId: mfo.storeId,
            voucherType: 'JOURNAL',
            voucherNumber: mfo.jobCardNumber,
            accountCode: '1320_WIP_MANUFACTURING',
            accountName: 'WIP Manufacturing (Operation Labour)',
            debit: numAmt,
            credit: 0,
            referenceType: 'ManufacturingOrder',
            referenceId: mfo.id,
            narration: `Operation (${opKey}) cost for ${mfo.jobCardNumber}`,
            createdById: userId
          },
          {
            tenantId,
            storeId: mfo.storeId,
            voucherType: 'JOURNAL',
            voucherNumber: mfo.jobCardNumber,
            accountCode: '2002_KARIGAR_AP',
            accountName: 'Karigar Labour Payable',
            debit: 0,
            credit: numAmt,
            referenceType: 'ManufacturingOrder',
            referenceId: mfo.id,
            narration: `Payable to ${mfo.karigar?.name || 'Karigar'} for ${opKey}`,
            createdById: userId
          }
        ]
      });
    }

    return await tx.manufacturingOrder.update({
      where: { id: mfo.id },
      data: {
        operationCosts: existingOps,
        labourCharge: Number((Number(mfo.labourCharge || 0) + numAmt).toFixed(2))
      },
      include: { karigar: true, logs: true }
    });
  });
};

const getJobWorkChallan = async (tenantId, orderId) => {
  const mfo = await prisma.manufacturingOrder.findFirst({
    where: { id: orderId, tenantId },
    include: { karigar: true, store: true, logs: true }
  });
  if (!mfo) throw ApiError.notFound('Manufacturing Job Card not found');

  const design = mfo.designMasterId && prisma.designMaster
    ? await prisma.designMaster.findFirst({ where: { id: mfo.designMasterId, tenantId } })
    : null;
  const businessSnapshot = await buildBusinessSnapshot({ tenantId, storeId: mfo.storeId });

  return {
    challanNumber: `JWC-${mfo.jobCardNumber}`,
    issuedAt: mfo.createdAt,
    businessSnapshot,
    jobCard: mfo,
    designMaster: design,
    karigar: mfo.karigar,
    metalSummary: {
      purity: mfo.targetPurity,
      issuedMetalGrams: Number(mfo.issuedMetalGrams || 0),
      fineMetalEquivalent: Number(toPureGoldGrams(Number(mfo.issuedMetalGrams || 0), mfo.targetPurity).toFixed(3)),
      issuedStoneCarats: Number(mfo.issuedStoneCarats || 0),
      expectedGrossWeight: Number(mfo.expectedGrossWeight || 0),
      expectedWastagePct: Number(mfo.expectedWastagePct || 0),
      receivedNetGrams: Number(mfo.receivedNetGrams || 0),
      actualWastageGrams: Number(mfo.actualWastageGrams || 0)
    },
    operationCosts: mfo.operationCosts || {},
    logs: mfo.logs || []
  };
};

module.exports = {
  MANUFACTURING_STAGES,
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
  getJobCardById,
  updateJobCard,
  cancelJobCard,
  issueMaterials,
  advanceManufacturingStage,
  transferJobCardKarigar,
  recordOperationCost,
  getJobWorkChallan,
  receiveFinishedGoods,
  payKarigarLabour,
  listJobCards
};
