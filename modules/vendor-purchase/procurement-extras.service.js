const prisma = require('../../config/prisma');
const ApiError = require('../../utils/ApiError');
const vendorLedgerService = require('../accounting/vendor-ledger.service');
const { nextBranchDocumentNumber } = require('../../utils/businessSnapshot');

const createStoneParcel = async (tenantId, payload, userId) => {
  const {
    storeId = null,
    vendorId = null,
    lotNumber,
    stoneType = 'Diamond',
    stoneOrigin = 'NATURAL',
    shape = null,
    cut = 'All',
    color = 'All',
    clarity = 'All',
    fluorescence = null,
    measurements = null,
    certification = null,
    certificateNumber = null,
    certificateUrl = null,
    totalCarats,
    costPerCarat = 0
  } = payload;

  if (!lotNumber || !totalCarats || Number(totalCarats) <= 0) {
    throw ApiError.badRequest('lotNumber and positive totalCarats are required');
  }

  const normalizedOrigin = String(stoneOrigin || 'NATURAL').toUpperCase() === 'LAB_GROWN' ? 'LAB_GROWN' : 'NATURAL';
  const cleanLot = String(lotNumber).trim().toUpperCase();
  const exists = await prisma.looseStoneParcel.findFirst({ where: { tenantId, lotNumber: cleanLot } });
  if (exists) throw ApiError.conflict(`Stone parcel lot "${cleanLot}" already exists`);

  const carats = Number(totalCarats);
  const rate = Number(costPerCarat || 0);
  const totalValue = Number((carats * rate).toFixed(2));

  return await prisma.$transaction(async (tx) => {
    const parcel = await tx.looseStoneParcel.create({
      data: {
        tenantId,
        storeId,
        vendorId,
        lotNumber: cleanLot,
        stoneType,
        stoneOrigin: normalizedOrigin,
        shape,
        cut,
        color,
        clarity,
        fluorescence,
        measurements,
        certification,
        certificateNumber,
        certificateUrl,
        openingCarats: carats,
        receivedCarats: 0,
        issuedCarats: 0,
        totalCarats: carats,
        remainingCarats: carats,
        costPerCarat: rate
      }
    });

    if (vendorId && totalValue > 0) {
      await vendorLedgerService.recordTransaction(
        {
          tenantId,
          vendorId,
          type: 'credit',
          amount: totalValue,
          transactionType: 'purchase',
          referenceId: parcel.id,
          notes: `Stone Parcel Intake ${cleanLot} (${carats} ct)`,
          performedBy: userId
        },
        tx
      );
      await tx.accountingEntry.createMany({
        data: [
          {
            tenantId,
            storeId,
            voucherType: 'PURCHASE',
            voucherNumber: cleanLot,
            accountCode: '1300_INVENTORY',
            accountName: 'Loose Stone & Diamond Inventory',
            debit: totalValue,
            credit: 0,
            referenceType: 'LooseStoneParcel',
            referenceId: parcel.id,
            narration: `Stone parcel ${cleanLot}`,
            createdById: userId
          },
          {
            tenantId,
            storeId,
            voucherType: 'PURCHASE',
            voucherNumber: cleanLot,
            accountCode: '2001_AP',
            accountName: 'Accounts Payable (Vendor)',
            debit: 0,
            credit: totalValue,
            referenceType: 'LooseStoneParcel',
            referenceId: parcel.id,
            narration: `Payable for parcel ${cleanLot}`,
            createdById: userId
          }
        ]
      });
    }

    return parcel;
  });
};

const listStoneParcels = async (tenantId) => {
  return await prisma.looseStoneParcel.findMany({ where: { tenantId }, orderBy: { createdAt: 'desc' } });
};

const updateStoneParcel = async (tenantId, parcelId, payload = {}) => {
  const parcel = await prisma.looseStoneParcel.findFirst({ where: { id: parcelId, tenantId } });
  if (!parcel) throw ApiError.notFound('Stone parcel not found');
  const receiveAdd = Number(payload.receiveCarats || 0);
  if (receiveAdd < 0) throw ApiError.badRequest('receiveCarats cannot be negative');

  const openingBase = Number(parcel.openingCarats ?? parcel.totalCarats ?? 0);
  const nextReceived = Number((Number(parcel.receivedCarats || 0) + receiveAdd).toFixed(3));
  const nextTotal = Number((Number(parcel.totalCarats || 0) + receiveAdd).toFixed(3));
  const nextRemaining = Number((Number(parcel.remainingCarats || 0) + receiveAdd).toFixed(3));

  return await prisma.looseStoneParcel.update({
    where: { id: parcel.id },
    data: {
      ...(payload.stoneOrigin !== undefined
        ? { stoneOrigin: String(payload.stoneOrigin).toUpperCase() === 'LAB_GROWN' ? 'LAB_GROWN' : 'NATURAL' }
        : {}),
      ...(payload.shape !== undefined ? { shape: payload.shape } : {}),
      ...(payload.cut !== undefined ? { cut: payload.cut } : {}),
      ...(payload.color !== undefined ? { color: payload.color } : {}),
      ...(payload.clarity !== undefined ? { clarity: payload.clarity } : {}),
      ...(payload.fluorescence !== undefined ? { fluorescence: payload.fluorescence } : {}),
      ...(payload.measurements !== undefined ? { measurements: payload.measurements } : {}),
      ...(payload.certification !== undefined ? { certification: payload.certification } : {}),
      ...(payload.certificateNumber !== undefined ? { certificateNumber: payload.certificateNumber } : {}),
      ...(payload.costPerCarat !== undefined ? { costPerCarat: Number(payload.costPerCarat) } : {}),
      ...(receiveAdd > 0
        ? {
            openingCarats: openingBase,
            receivedCarats: nextReceived,
            totalCarats: nextTotal,
            remainingCarats: nextRemaining
          }
        : {})
    }
  });
};

const deleteStoneParcel = async (tenantId, parcelId) => {
  const parcel = await prisma.looseStoneParcel.findFirst({ where: { id: parcelId, tenantId } });
  if (!parcel) throw ApiError.notFound('Stone parcel not found');
  if (Number(parcel.remainingCarats) < Number(parcel.totalCarats)) {
    throw ApiError.badRequest('Cannot delete stone parcel after carats have been consumed');
  }
  await prisma.looseStoneParcel.delete({ where: { id: parcel.id } });
  return { deleted: true, id: parcel.id };
};

const consumeStoneParcel = async (tenantId, parcelId, caratsUsed) => {
  const qty = Number(caratsUsed);
  if (!qty || qty <= 0) throw ApiError.badRequest('Positive caratsUsed is required');
  const parcel = await prisma.looseStoneParcel.findFirst({ where: { id: parcelId, tenantId } });
  if (!parcel) throw ApiError.notFound('Stone parcel not found');
  if (Number(parcel.remainingCarats) < qty) {
    throw ApiError.badRequest(`Insufficient carats in parcel ${parcel.lotNumber}`);
  }
  const prevIssued = parcel.issuedCarats != null
    ? Number(parcel.issuedCarats)
    : Number(Math.max(0, Number(parcel.totalCarats || 0) - Number(parcel.remainingCarats || 0)).toFixed(3));
  return await prisma.looseStoneParcel.update({
    where: { id: parcel.id },
    data: {
      openingCarats: parcel.openingCarats != null ? Number(parcel.openingCarats) : Number(parcel.totalCarats || 0),
      issuedCarats: Number((prevIssued + qty).toFixed(3)),
      remainingCarats: Number((Number(parcel.remainingCarats) - qty).toFixed(3))
    }
  });
};

const reconcileStoneParcels = async (tenantId, storeId = null) => {
  const parcels = await prisma.looseStoneParcel.findMany({
    where: { tenantId, ...(storeId ? { storeId } : {}) },
    orderBy: { createdAt: 'desc' }
  });
  const rows = parcels.map((p) => {
    const opening = Number(p.openingCarats ?? p.totalCarats ?? 0);
    const received = Number(p.receivedCarats || 0);
    const issued = p.issuedCarats != null
      ? Number(p.issuedCarats)
      : Number(Math.max(0, Number(p.totalCarats || 0) - Number(p.remainingCarats || 0)).toFixed(3));
    const expectedClosing = Number((opening + received - issued).toFixed(3));
    const closing = Number(p.remainingCarats || 0);
    const variance = Number((closing - expectedClosing).toFixed(3));
    return {
      id: p.id,
      lotNumber: p.lotNumber,
      stoneType: p.stoneType,
      stoneOrigin: p.stoneOrigin || 'NATURAL',
      fluorescence: p.fluorescence || null,
      measurements: p.measurements || null,
      openingCarats: opening,
      receivedCarats: received,
      issuedCarats: issued,
      expectedClosingCarats: expectedClosing,
      closingCarats: closing,
      varianceCarats: variance,
      isBalanced: Math.abs(variance) <= 0.001,
      valuation: Number((closing * Number(p.costPerCarat || 0)).toFixed(2))
    };
  });
  return {
    rows,
    summary: {
      totalLots: rows.length,
      openingCarats: Number(rows.reduce((s, r) => s + r.openingCarats, 0).toFixed(3)),
      receivedCarats: Number(rows.reduce((s, r) => s + r.receivedCarats, 0).toFixed(3)),
      issuedCarats: Number(rows.reduce((s, r) => s + r.issuedCarats, 0).toFixed(3)),
      closingCarats: Number(rows.reduce((s, r) => s + r.closingCarats, 0).toFixed(3)),
      totalValuation: Number(rows.reduce((s, r) => s + r.valuation, 0).toFixed(2)),
      allBalanced: rows.every((r) => r.isBalanced)
    }
  };
};

/**
 * Raw Metal / Bullion Purchase into branch RawMetalStock + VendorLedger + balanced Accounting
 */
const recordRawMetalPurchase = async (tenantId, storeId = null, payload, userId) => {
  const { vendorId = null, metalType = 'Gold', purity = '24K', weightGrams, ratePerGram } = payload;
  const wt = Number(weightGrams);
  const rate = Number(ratePerGram);
  if (!wt || wt <= 0 || !rate || rate <= 0) {
    throw ApiError.badRequest('Positive weightGrams and ratePerGram are required');
  }

  const totalCost = Number((wt * rate).toFixed(2));

  return await prisma.$transaction(async (tx) => {
    const existing = await tx.rawMetalStock.findFirst({
      where: { tenantId, storeId, metalType, purity }
    });

    let stockRow;
    if (existing) {
      const oldWt = Number(existing.balanceGrams);
      const oldCost = oldWt * Number(existing.avgCostPerGram || 0);
      const newWt = Number((oldWt + wt).toFixed(3));
      const newAvg = Number(((oldCost + totalCost) / newWt).toFixed(2));
      stockRow = await tx.rawMetalStock.update({
        where: { id: existing.id },
        data: { balanceGrams: newWt, avgCostPerGram: newAvg }
      });
    } else {
      stockRow = await tx.rawMetalStock.create({
        data: { tenantId, storeId, metalType, purity, balanceGrams: wt, avgCostPerGram: rate }
      });
    }

    if (vendorId) {
      await vendorLedgerService.recordTransaction(
        {
          tenantId,
          vendorId,
          type: 'credit',
          amount: totalCost,
          transactionType: 'purchase',
          referenceId: stockRow.id,
          notes: `Raw ${metalType} (${purity}) ${wt}g @ ₹${rate}/g`,
          performedBy: userId
        },
        tx
      );
    }

    const voucherNumber = `RAW-${Date.now()}`;
    await tx.accountingEntry.createMany({
      data: [
        {
          tenantId,
          storeId,
          voucherType: 'PURCHASE',
          voucherNumber,
          accountCode: '1300_INVENTORY',
          accountName: 'Raw Bullion & Metal Inventory',
          debit: totalCost,
          credit: 0,
          referenceType: 'RawMetalStock',
          referenceId: stockRow.id,
          narration: `Raw ${metalType} ${purity} (${wt}g)`,
          createdById: userId
        },
        {
          tenantId,
          storeId,
          voucherType: 'PURCHASE',
          voucherNumber,
          accountCode: vendorId ? '2001_AP' : '1001_CASH',
          accountName: vendorId ? 'Accounts Payable (Vendor)' : 'Branch Cash in Hand',
          debit: 0,
          credit: totalCost,
          referenceType: 'RawMetalStock',
          referenceId: stockRow.id,
          narration: `Raw metal settlement ${wt}g`,
          createdById: userId
        }
      ]
    });

    return stockRow;
  });
};

const listRawMetalStock = async (tenantId, storeId = null) => {
  return await prisma.rawMetalStock.findMany({
    where: { tenantId, ...(storeId ? { storeId } : {}) }
  });
};

const adjustRawMetalStock = async (tenantId, stockId, { adjustmentGrams, reason = 'Manual weight reconciliation' }, userId) => {
  const delta = Number(adjustmentGrams);
  if (!Number.isFinite(delta) || delta === 0) {
    throw ApiError.badRequest('Non-zero adjustmentGrams is required');
  }
  return await prisma.$transaction(async (tx) => {
    const stock = await tx.rawMetalStock.findFirst({ where: { id: stockId, tenantId } });
    if (!stock) throw ApiError.notFound('Raw metal stock lot not found');
    const nextBalance = Number((Number(stock.balanceGrams || 0) + delta).toFixed(3));
    if (nextBalance < 0) {
      throw ApiError.badRequest(`Insufficient raw metal balance (current ${stock.balanceGrams}g, adjustment ${delta}g)`);
    }
    const updated = await tx.rawMetalStock.update({
      where: { id: stock.id },
      data: { balanceGrams: nextBalance }
    });
    const adjValue = Number((Math.abs(delta) * Number(stock.avgCostPerGram || 0)).toFixed(2));
    if (adjValue > 0) {
      await tx.accountingEntry.createMany({
        data: [
          {
            tenantId,
            storeId: stock.storeId || null,
            voucherType: 'JOURNAL',
            voucherNumber: `RMADJ-${Date.now()}`,
            accountCode: '1300_INVENTORY',
            accountName: 'Raw Bullion Stock Adjustment',
            debit: delta > 0 ? adjValue : 0,
            credit: delta < 0 ? adjValue : 0,
            referenceType: 'RawMetalStock',
            referenceId: stock.id,
            narration: `${stock.metalType} ${stock.purity} ${delta > 0 ? '+' : ''}${delta}g: ${reason}`,
            createdById: userId
          },
          {
            tenantId,
            storeId: stock.storeId || null,
            voucherType: 'JOURNAL',
            voucherNumber: `RMADJ-${Date.now()}`,
            accountCode: delta > 0 ? '4200_RETURN_DEDUCTION' : '5000_EXP_MISC',
            accountName: delta > 0 ? 'Bullion Weight Gain' : 'Bullion Melting / Weight Loss',
            debit: delta < 0 ? adjValue : 0,
            credit: delta > 0 ? adjValue : 0,
            referenceType: 'RawMetalStock',
            referenceId: stock.id,
            narration: `${stock.metalType} ${stock.purity} adjustment: ${reason}`,
            createdById: userId
          }
        ]
      });
    }
    return updated;
  });
};

/**
 * Vendor Credit Note / Purchase Price Difference Adjustment
 */
const recordVendorCreditNote = async (tenantId, storeId = null, vendorId, { amount, reason = 'Price difference / Vendor credit note' }, userId) => {
  const amt = Number(amount);
  if (!vendorId || !amt || amt <= 0) throw ApiError.badRequest('vendorId and positive amount required');

  return await prisma.$transaction(async (tx) => {
    const voucherNumber = storeId
      ? await nextBranchDocumentNumber({ tx, tenantId, storeId, docType: 'VENDOR_CN', prefix: 'VCN', padLength: 4 })
      : `VCN-${Date.now()}`;

    const entry = await vendorLedgerService.recordTransaction(
      {
        tenantId,
        vendorId,
        type: 'debit',
        amount: amt,
        transactionType: 'credit_note',
        referenceId: voucherNumber,
        notes: `${voucherNumber}: ${reason}`,
        performedBy: userId
      },
      tx
    );

    await tx.accountingEntry.createMany({
      data: [
        {
          tenantId,
          storeId,
          voucherType: 'CREDIT_NOTE',
          voucherNumber,
          accountCode: '2001_AP',
          accountName: 'Accounts Payable (Vendor)',
          debit: amt,
          credit: 0,
          referenceType: 'VendorLedger',
          referenceId: entry.id,
          narration: reason,
          createdById: userId
        },
        {
          tenantId,
          storeId,
          voucherType: 'CREDIT_NOTE',
          voucherNumber,
          accountCode: '1300_INVENTORY',
          accountName: 'Purchase Price Adjustment',
          debit: 0,
          credit: amt,
          referenceType: 'VendorLedger',
          referenceId: entry.id,
          narration: reason,
          createdById: userId
        }
      ]
    });

    return entry;
  });
};

/**
 * Settle Paid Vendor Advance against Vendor Payable Outstanding
 */
const settleVendorAdvance = async (tenantId, storeId = null, vendorId, amount, userId) => {
  const amt = Number(amount);
  const vendor = await prisma.vendor.findFirst({ where: { id: vendorId, tenantId } });
  if (!vendor) throw ApiError.notFound('Vendor not found');
  if (!amt || amt <= 0) throw ApiError.badRequest('Positive settlement amount is required');
  if (Number(vendor.advanceBalance || 0) < amt) {
    throw ApiError.badRequest(`Insufficient vendor advance balance (available ₹${vendor.advanceBalance || 0})`);
  }

  return await prisma.$transaction(async (tx) => {
    const entry = await vendorLedgerService.recordTransaction(
      {
        tenantId,
        vendorId,
        type: 'debit',
        amount: amt,
        transactionType: 'advance_adjustment',
        notes: `Adjusted advance ₹${amt} against vendor payable`,
        performedBy: userId
      },
      tx
    );

    const voucherNumber = `ADVSET-${Date.now()}`;
    await tx.accountingEntry.createMany({
      data: [
        {
          tenantId,
          storeId,
          voucherType: 'JOURNAL',
          voucherNumber,
          accountCode: '2001_AP',
          accountName: 'Accounts Payable (Vendor)',
          debit: amt,
          credit: 0,
          referenceType: 'VendorLedger',
          referenceId: entry.id,
          narration: `Advance adjusted for ${vendor.name}`,
          createdById: userId
        },
        {
          tenantId,
          storeId,
          voucherType: 'JOURNAL',
          voucherNumber,
          accountCode: '1500_VENDOR_ADVANCE',
          accountName: 'Advance to Suppliers',
          debit: 0,
          credit: amt,
          referenceType: 'VendorLedger',
          referenceId: entry.id,
          narration: `Advance adjusted for ${vendor.name}`,
          createdById: userId
        }
      ]
    });

    return entry;
  });
};

module.exports = {
  createStoneParcel,
  listStoneParcels,
  updateStoneParcel,
  deleteStoneParcel,
  consumeStoneParcel,
  reconcileStoneParcels,
  recordRawMetalPurchase,
  listRawMetalStock,
  adjustRawMetalStock,
  recordVendorCreditNote,
  settleVendorAdvance
};
