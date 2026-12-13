const prisma = require('../../config/prisma');
const ApiError = require('../../utils/ApiError');
const { nextBranchDocumentNumber } = require('../../utils/businessSnapshot');
const { updateCashbookOnEventPrisma } = require('./cashbook.service');
const { assertPeriodUnlocked } = require('./accounting.service');

const SECTION_DEFAULT_RATES = {
  TDS_194C: { sectionCode: '194C', defaultRate: 1.0, label: 'Contractor / Karigar Job-Work (194C)' },
  TDS_194H: { sectionCode: '194H', defaultRate: 5.0, label: 'Commission / Brokerage (194H)' },
  TDS_194J: { sectionCode: '194J', defaultRate: 10.0, label: 'Professional / Technical Fees (194J)' },
  TCS_206C: { sectionCode: '206C', defaultRate: 0.1, label: 'High-Value Sales TCS Collection (206C)' }
};

/**
 * Record Statutory TDS Deduction or TCS Collection & Post Balanced GL
 */
const recordTaxWithholding = async (tenantId, storeId = null, payload = {}, userId) => {
  const {
    taxType = 'TDS_194C',
    partyType = 'KARIGAR',
    partyId = null,
    partyName,
    partyPan = null,
    grossAmount,
    ratePercent
  } = payload;

  const meta = SECTION_DEFAULT_RATES[String(taxType).toUpperCase()];
  if (!meta) {
    throw ApiError.badRequest(`Invalid taxType. Allowed: ${Object.keys(SECTION_DEFAULT_RATES).join(', ')}`);
  }
  const gross = Number(grossAmount);
  if (!gross || gross <= 0) throw ApiError.badRequest('Positive grossAmount is required');
  if (!partyName) throw ApiError.badRequest('partyName is required for TDS/TCS register');

  const cleanPan = partyPan ? String(partyPan).trim().toUpperCase() : null;
  if (cleanPan && !/^[A-Z]{5}[0-9]{4}[A-Z]{1}$/.test(cleanPan)) {
    throw ApiError.badRequest('Invalid PAN format. Expected ABCDE1234F');
  }

  // Section 206AA (20% TDS without PAN) & Section 206CC (5% TCS without PAN)
  const isTds = String(taxType).toUpperCase().startsWith('TDS_');
  const resolvedRate = ratePercent !== undefined
    ? Number(ratePercent)
    : (!cleanPan ? (isTds ? 20.0 : 5.0) : meta.defaultRate);

  const taxAmount = Number(((gross * resolvedRate) / 100).toFixed(2));
  const netPayable = isTds ? Number((gross - taxAmount).toFixed(2)) : Number((gross + taxAmount).toFixed(2));

  await assertPeriodUnlocked(tenantId, new Date());

  return await prisma.$transaction(async (tx) => {
    const entryNumber = storeId
      ? await nextBranchDocumentNumber({
          tenantId,
          storeId,
          docType: isTds ? 'TDS' : 'TCS',
          prefix: isTds ? 'TDS' : 'TCS',
          padLength: 4
        })
      : `${isTds ? 'TDS' : 'TCS'}-${Date.now()}`;

    const entry = await tx.taxWithholdingEntry.create({
      data: {
        tenantId,
        storeId: storeId || null,
        entryNumber,
        taxType: String(taxType).toUpperCase(),
        sectionCode: meta.sectionCode,
        partyType: String(partyType).toUpperCase(),
        partyId,
        partyName: String(partyName).trim(),
        partyPan: cleanPan,
        grossAmount: gross,
        ratePercent: resolvedRate,
        taxAmount,
        netPayable,
        status: 'deducted',
        createdById: userId
      }
    });

    if (taxAmount > 0 && tx.accountingEntry) {
      const taxAcctCode = isTds ? '2210_TDS_PAYABLE' : '2215_TCS_PAYABLE';
      const taxAcctName = isTds ? `TDS Payable (Sec ${meta.sectionCode})` : `TCS Payable (Sec ${meta.sectionCode})`;
      const contraCode = isTds
        ? (String(partyType).toUpperCase() === 'KARIGAR' ? '2002_KARIGAR_AP' : '2001_AP')
        : '1200_AR';
      const contraName = isTds
        ? (String(partyType).toUpperCase() === 'KARIGAR' ? 'Karigar Payable (TDS Deducted)' : 'Vendor AP (TDS Deducted)')
        : 'Customer / Dealer Receivable (TCS)';

      await tx.accountingEntry.createMany({
        data: [
          {
            tenantId,
            storeId: storeId || null,
            voucherType: 'JOURNAL',
            voucherNumber: entryNumber,
            accountCode: contraCode,
            accountName: contraName,
            debit: taxAmount,
            credit: 0,
            referenceType: 'TaxWithholdingEntry',
            referenceId: entry.id,
            narration: `${meta.sectionCode} @ ${resolvedRate}% on ₹${gross} (${partyName})`,
            createdById: userId
          },
          {
            tenantId,
            storeId: storeId || null,
            voucherType: 'JOURNAL',
            voucherNumber: entryNumber,
            accountCode: taxAcctCode,
            accountName: taxAcctName,
            debit: 0,
            credit: taxAmount,
            referenceType: 'TaxWithholdingEntry',
            referenceId: entry.id,
            narration: `${entryNumber} statutory liability`,
            createdById: userId
          }
        ]
      });
    }

    // Keep Karigar, Vendor & Customer subledgers in sync with AP/AR GL adjustments when partyId is provided
    if (taxAmount > 0 && partyId) {
      const pType = String(partyType).toUpperCase();
      if (isTds && pType === 'KARIGAR' && tx.karigar) {
        const k = await tx.karigar.findFirst({ where: { id: partyId, tenantId } });
        if (k) {
          await tx.karigar.update({
            where: { id: k.id },
            data: { labourBalance: Number(Math.max(0, Number(k.labourBalance || 0) - taxAmount).toFixed(2)) }
          });
        }
      } else if (isTds && pType === 'VENDOR' && tx.vendor) {
        const vendorLedgerService = require('../vendor-purchase/vendor-ledger.service');
        await vendorLedgerService.recordTransaction({
          tenantId,
          vendorId: partyId,
          type: 'debit',
          amount: taxAmount,
          transactionType: 'tds_deduction',
          referenceId: entry.id,
          notes: `TDS ${meta.sectionCode} withheld (${entryNumber})`,
          performedBy: userId
        }, tx).catch(() => {});
      } else if (!isTds) {
        const customerLedgerService = require('./customer-ledger.service');
        await customerLedgerService.recordTransactionPrisma({
          tenantId,
          storeId: storeId || null,
          customerId: partyId,
          type: 'debit',
          amount: taxAmount,
          transactionType: 'tcs_charge',
          referenceId: entry.id,
          referenceModel: 'TaxWithholdingEntry',
          notes: `TCS ${meta.sectionCode} charged (${entryNumber})`,
          performedBy: userId
        }, tx).catch(() => {});
      }
    }

    return entry;
  });
};

const remitTaxChallan = async (tenantId, entryId, { challanNumber, paymentMethod = 'bank' }, userId) => {
  if (!challanNumber) throw ApiError.badRequest('Government Challan / BSR CIN is required for remittance');
  await assertPeriodUnlocked(tenantId, new Date());
  return await prisma.$transaction(async (tx) => {
    const entry = await tx.taxWithholdingEntry.findFirst({ where: { id: entryId, tenantId } });
    if (!entry) throw ApiError.notFound('Tax withholding entry not found');
    if (entry.status === 'remitted') throw ApiError.badRequest(`Entry ${entry.entryNumber} is already remitted`);

    const isTds = String(entry.taxType).startsWith('TDS_');
    const taxAcctCode = isTds ? '2210_TDS_PAYABLE' : '2215_TCS_PAYABLE';
    const taxAcctName = isTds ? `TDS Payable (Sec ${entry.sectionCode})` : `TCS Payable (Sec ${entry.sectionCode})`;
    const bankCode = paymentMethod === 'cash' ? '1001_CASH' : '1002_BANK';
    const bankName = paymentMethod === 'cash' ? 'Branch Cash in Hand' : 'Branch Bank Account';
    const amt = Number(entry.taxAmount || 0);

    if (amt > 0 && tx.accountingEntry) {
      await tx.accountingEntry.createMany({
        data: [
          {
            tenantId,
            storeId: entry.storeId || null,
            voucherType: 'PAYMENT',
            voucherNumber: String(challanNumber).trim(),
            accountCode: taxAcctCode,
            accountName: taxAcctName,
            debit: amt,
            credit: 0,
            referenceType: 'TaxWithholdingEntry',
            referenceId: entry.id,
            narration: `Statutory challan ${challanNumber} settled (${entry.entryNumber})`,
            createdById: userId
          },
          {
            tenantId,
            storeId: entry.storeId || null,
            voucherType: 'PAYMENT',
            voucherNumber: String(challanNumber).trim(),
            accountCode: bankCode,
            accountName: bankName,
            debit: 0,
            credit: amt,
            referenceType: 'TaxWithholdingEntry',
            referenceId: entry.id,
            narration: `TDS/TCS challan remittance (${challanNumber})`,
            createdById: userId
          }
        ]
      });
    }

    return await tx.taxWithholdingEntry.update({
      where: { id: entry.id },
      data: {
        status: 'remitted',
        challanNumber: String(challanNumber).trim(),
        remittedAt: new Date()
      }
    });
  });
};

const listTaxWithholdings = async (tenantId, taxType = null) => {
  return await prisma.taxWithholdingEntry.findMany({
    where: { tenantId, ...(taxType ? { taxType: String(taxType).toUpperCase() } : {}) },
    orderBy: { createdAt: 'desc' }
  });
};

/**
 * Petty Cash Imprest: Replenish petty cash box from main cash OR spend small daily cash expense
 */
const recordPettyCash = async (tenantId, storeId, payload = {}, userId) => {
  const { mode = 'spend', amount, category = 'misc', notes = '' } = payload;
  const numAmt = Number(amount);
  if (!storeId) throw ApiError.badRequest('Branch storeId is required for Petty Cash');
  if (!numAmt || numAmt <= 0) throw ApiError.badRequest('Positive petty cash amount is required');
  if (!['replenish', 'spend'].includes(mode)) throw ApiError.badRequest('mode must be replenish or spend');

  await assertPeriodUnlocked(tenantId, new Date());
  return await prisma.$transaction(async (tx) => {
    const voucherNo = `PC-${Date.now().toString().slice(-6)}`;
    if (mode === 'replenish') {
      if (updateCashbookOnEventPrisma) {
        await updateCashbookOnEventPrisma(storeId, numAmt, 'cash', 'expense', tx);
      }
      await tx.accountingEntry.createMany({
        data: [
          {
            tenantId,
            storeId,
            voucherType: 'CONTRA',
            voucherNumber: voucherNo,
            accountCode: '1005_PETTY_CASH',
            accountName: 'Branch Petty Cash Box',
            debit: numAmt,
            credit: 0,
            referenceType: 'PettyCash',
            referenceId: storeId,
            narration: notes || 'Petty cash imprest replenished',
            createdById: userId
          },
          {
            tenantId,
            storeId,
            voucherType: 'CONTRA',
            voucherNumber: voucherNo,
            accountCode: '1001_CASH',
            accountName: 'Main Branch Cash Drawer',
            debit: 0,
            credit: numAmt,
            referenceType: 'PettyCash',
            referenceId: storeId,
            narration: notes || 'Cash moved to Petty Cash box',
            createdById: userId
          }
        ]
      });
    } else {
      await tx.expense.create({
        data: {
          tenantId,
          storeId,
          category: `petty_${category}`,
          amount: numAmt,
          date: new Date(),
          notes: notes || `Petty cash expense (${category})`,
          performedById: userId
        }
      });
      await tx.accountingEntry.createMany({
        data: [
          {
            tenantId,
            storeId,
            voucherType: 'PAYMENT',
            voucherNumber: voucherNo,
            accountCode: `5000_EXP_${String(category).toUpperCase()}`,
            accountName: `Petty Expense - ${category}`,
            debit: numAmt,
            credit: 0,
            referenceType: 'PettyCash',
            referenceId: storeId,
            narration: notes || `Petty spend: ${category}`,
            createdById: userId
          },
          {
            tenantId,
            storeId,
            voucherType: 'PAYMENT',
            voucherNumber: voucherNo,
            accountCode: '1005_PETTY_CASH',
            accountName: 'Branch Petty Cash Box',
            debit: 0,
            credit: numAmt,
            referenceType: 'PettyCash',
            referenceId: storeId,
            narration: `Paid from Petty Cash (${category})`,
            createdById: userId
          }
        ]
      });
    }

    const entries = await tx.accountingEntry.findMany({
      where: { tenantId, storeId, accountCode: '1005_PETTY_CASH' }
    });
    const balance = Number(entries.reduce((s, e) => s + Number(e.debit || 0) - Number(e.credit || 0), 0).toFixed(2));
    return { voucherNumber: voucherNo, mode, amount: numAmt, pettyCashBalance: balance };
  });
};

/**
 * Automated Inventory-to-GL Cost Reconciliation Audit
 */
const verifyInventoryToGlReconciliation = async (tenantId, storeId = null) => {
  let finishedVal = 0;
  if (storeId) {
    const [store, balances] = await Promise.all([
      prisma.store.findFirst({ where: { id: storeId, tenantId }, select: { shop_id: true } }),
      prisma.inventoryBalance.findMany({
        where: { tenantId, storeId, quantity: { gt: 0 } },
        select: { productId: true, quantity: true }
      })
    ]);
    const balMap = new Map(balances.map((b) => [b.productId, Number(b.quantity || 0)]));
    const balIds = Array.from(balMap.keys());
    const orClauses = [];
    if (store?.shop_id) orClauses.push({ shopId: store.shop_id });
    if (balIds.length > 0) orClauses.push({ id: { in: balIds } });
    const branchProducts = orClauses.length > 0
      ? await prisma.product.findMany({
          where: { tenantId, deletedAt: null, stock: { gt: 0 }, OR: orClauses },
          select: { id: true, stock: true, purchasePrice: true }
        })
      : [];
    finishedVal = branchProducts.reduce((s, p) => {
      const qty = balMap.has(p.id) ? balMap.get(p.id) : Number(p.stock || 0);
      return s + qty * Number(p.purchasePrice || 0);
    }, 0);
  } else {
    const products = await prisma.product.findMany({
      where: { tenantId, deletedAt: null, stock: { gt: 0 } },
      select: { stock: true, purchasePrice: true }
    });
    finishedVal = products.reduce((s, p) => s + Number(p.stock || 0) * Number(p.purchasePrice || 0), 0);
  }

  const [rawStocks, stoneParcels, glRows] = await Promise.all([
    prisma.rawMetalStock ? prisma.rawMetalStock.findMany({ where: { tenantId, ...(storeId ? { storeId } : {}) } }) : [],
    prisma.looseStoneParcel ? prisma.looseStoneParcel.findMany({ where: { tenantId, ...(storeId ? { storeId } : {}) } }) : [],
    prisma.accountingEntry.findMany({
      where: {
        tenantId,
        ...(storeId ? { storeId } : {}),
        accountCode: { in: ['1300_INVENTORY', '1320_WIP_MANUFACTURING'] }
      }
    })
  ]);
  const rawVal = rawStocks.reduce((s, r) => s + Number(r.balanceGrams || 0) * Number(r.avgCostPerGram || 0), 0);
  const stoneVal = stoneParcels.reduce((s, st) => s + Number(st.remainingCarats || 0) * Number(st.costPerCarat || 0), 0);
  const physicalTotalValuationInr = Number((finishedVal + rawVal + stoneVal).toFixed(2));

  const glInventoryNetInr = Number(
    glRows.reduce((s, r) => s + Number(r.debit || 0) - Number(r.credit || 0), 0).toFixed(2)
  );
  const varianceInr = Number((physicalTotalValuationInr - glInventoryNetInr).toFixed(2));

  return {
    finishedJewelleryCostInr: Number(finishedVal.toFixed(2)),
    rawMetalCostInr: Number(rawVal.toFixed(2)),
    looseStoneCostInr: Number(stoneVal.toFixed(2)),
    physicalTotalValuationInr,
    glInventoryAndWipNetInr: glInventoryNetInr,
    varianceInr,
    status: Math.abs(varianceInr) < 1 ? 'RECONCILED' : 'VARIANCE_REVIEW'
  };
};

module.exports = {
  SECTION_DEFAULT_RATES,
  recordTaxWithholding,
  remitTaxChallan,
  listTaxWithholdings,
  recordPettyCash,
  verifyInventoryToGlReconciliation
};
