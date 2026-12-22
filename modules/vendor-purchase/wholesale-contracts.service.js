const prisma = require('../../config/prisma');
const ApiError = require('../../utils/ApiError');
const { nextBranchDocumentNumber } = require('../../utils/businessSnapshot');
const { toPureGoldGrams } = require('../../utils/purityHelper');
const vendorLedgerService = require('../accounting/vendor-ledger.service');
const cashbookService = require('../accounting/cashbook.service');
const { validateAndCheckDuplicateUtr, isNeftOrBankTransfer } = require('../../utils/utrValidator');

const CONTRACT_TYPES = ['FIXED_PURCHASE', 'UNFIXED_PURCHASE', 'FIXED_SALE', 'UNFIXED_SALE'];

// ---------------------------------------------------------
// WHOLESALE B2B DEALER MASTER & CREDIT CONTROL
// ---------------------------------------------------------

const createWholesaleDealer = async (tenantId, payload = {}) => {
  const {
    dealerCode = null,
    businessName,
    contactName = null,
    phone,
    email = null,
    gstin = null,
    pan = null,
    tier = 'GOLD',
    makingSlabPct = 5.0,
    wastageSlabPct = 1.5,
    creditLimitInr = 0,
    creditLimitGrams = 0
  } = payload;

  if (!businessName || !phone) {
    throw ApiError.badRequest('businessName and phone are required for Wholesale Dealer');
  }

  const cleanCode = dealerCode
    ? String(dealerCode).trim().toUpperCase()
    : `DLR-${String(phone).replace(/\D/g, '').slice(-6)}`;

  const dup = await prisma.wholesaleDealer.findFirst({ where: { tenantId, dealerCode: cleanCode } });
  if (dup) throw ApiError.conflict(`Dealer code "${cleanCode}" already exists`);

  return await prisma.wholesaleDealer.create({
    data: {
      tenantId,
      dealerCode: cleanCode,
      businessName: String(businessName).trim(),
      contactName,
      phone: String(phone).trim(),
      email,
      gstin: gstin ? String(gstin).trim().toUpperCase() : null,
      pan: pan ? String(pan).trim().toUpperCase() : null,
      tier: String(tier || 'GOLD').toUpperCase(),
      makingSlabPct: Number(makingSlabPct || 0),
      wastageSlabPct: Number(wastageSlabPct || 0),
      creditLimitInr: Number(creditLimitInr || 0),
      creditLimitGrams: Number(creditLimitGrams || 0)
    }
  });
};

const listWholesaleDealers = async (tenantId) => {
  return await prisma.wholesaleDealer.findMany({
    where: { tenantId, isActive: true },
    orderBy: { businessName: 'asc' }
  });
};

const updateWholesaleDealer = async (tenantId, dealerId, payload = {}) => {
  const d = await prisma.wholesaleDealer.findFirst({ where: { id: dealerId, tenantId } });
  if (!d) throw ApiError.notFound('Wholesale dealer not found');
  return await prisma.wholesaleDealer.update({
    where: { id: d.id },
    data: {
      ...(payload.businessName ? { businessName: String(payload.businessName).trim() } : {}),
      ...(payload.contactName !== undefined ? { contactName: payload.contactName } : {}),
      ...(payload.phone ? { phone: String(payload.phone).trim() } : {}),
      ...(payload.tier ? { tier: String(payload.tier).toUpperCase() } : {}),
      ...(payload.makingSlabPct !== undefined ? { makingSlabPct: Number(payload.makingSlabPct) } : {}),
      ...(payload.wastageSlabPct !== undefined ? { wastageSlabPct: Number(payload.wastageSlabPct) } : {}),
      ...(payload.creditLimitInr !== undefined ? { creditLimitInr: Number(payload.creditLimitInr) } : {}),
      ...(payload.creditLimitGrams !== undefined ? { creditLimitGrams: Number(payload.creditLimitGrams) } : {}),
      ...(payload.isActive !== undefined ? { isActive: Boolean(payload.isActive) } : {})
    }
  });
};

// ---------------------------------------------------------
// FIXED & UNFIXED RATE METAL CONTRACTS + SETTLEMENT
// ---------------------------------------------------------

const createMetalContract = async (tenantId, storeId = null, payload = {}, userId) => {
  const {
    contractType = 'UNFIXED_PURCHASE',
    vendorId = null,
    dealerId = null,
    partyName,
    metalType = 'Gold',
    purity = '24K',
    grossGrams,
    lockedRatePerGram = 0,
    dueDate = null,
    notes = ''
  } = payload;

  const cleanType = String(contractType).toUpperCase();
  if (!CONTRACT_TYPES.includes(cleanType)) {
    throw ApiError.badRequest(`Invalid contractType. Allowed: ${CONTRACT_TYPES.join(', ')}`);
  }
  const gross = Number(grossGrams);
  if (!gross || gross <= 0) throw ApiError.badRequest('Positive grossGrams is required');

  const isFixedInitial = cleanType.startsWith('FIXED_');
  const rate = Number(lockedRatePerGram || 0);
  if (isFixedInitial && rate <= 0) {
    throw ApiError.badRequest('Positive lockedRatePerGram is required for Fixed Rate contracts');
  }

  const fineGrams = Number(toPureGoldGrams(gross, purity).toFixed(3));
  const fixedGrams = isFixedInitial ? fineGrams : 0;
  const totalValueInr = isFixedInitial ? Number((fineGrams * rate).toFixed(2)) : 0;
  const isPurchase = cleanType.endsWith('_PURCHASE');
  const isSale = cleanType.endsWith('_SALE');

  return await prisma.$transaction(async (tx) => {
    let resolvedPartyName = partyName ? String(partyName).trim() : '';
    let dealer = null;
    if (dealerId) {
      dealer = await tx.wholesaleDealer.findFirst({ where: { id: dealerId, tenantId } });
      if (!dealer) throw ApiError.notFound('Wholesale dealer not found in your shop');
      resolvedPartyName = resolvedPartyName || dealer.businessName;

      if (isSale) {
        if (Number(dealer.creditLimitGrams || 0) > 0 && Number(dealer.outstandingFineGrams || 0) + fineGrams > Number(dealer.creditLimitGrams)) {
          throw ApiError.badRequest(`Dealer fine-gold credit limit (${dealer.creditLimitGrams}g) exceeded`);
        }
        if (totalValueInr > 0 && Number(dealer.creditLimitInr || 0) > 0 && Number(dealer.outstandingInr || 0) + totalValueInr > Number(dealer.creditLimitInr)) {
          throw ApiError.badRequest(`Dealer INR credit limit (₹${dealer.creditLimitInr}) exceeded`);
        }
      }
    }

    if (vendorId && !resolvedPartyName) {
      const vendor = await tx.vendor.findFirst({ where: { id: vendorId, tenantId } });
      if (!vendor) throw ApiError.notFound('Vendor not found in your shop');
      resolvedPartyName = vendor.name;
    }
    if (!resolvedPartyName) throw ApiError.badRequest('partyName (or dealerId / vendorId) is required');

    const prefixMap = {
      FIXED_PURCHASE: 'FXP',
      UNFIXED_PURCHASE: 'UFP',
      FIXED_SALE: 'FXS',
      UNFIXED_SALE: 'UFS'
    };
    const contractNumber = storeId
      ? await nextBranchDocumentNumber({
          tenantId,
          storeId,
          docType: cleanType,
          prefix: prefixMap[cleanType],
          padLength: 4
        })
      : `${prefixMap[cleanType]}-${Date.now()}`;

    // Adjust RawMetalStock (Physical metal delivered in or shipped out)
    if (tx.rawMetalStock) {
      const existingPool = await tx.rawMetalStock.findFirst({
        where: { tenantId, storeId: storeId || null, metalType, purity }
      });
      if (isPurchase) {
        if (existingPool) {
          const oldWt = Number(existingPool.balanceGrams || 0);
          const nextWt = Number((oldWt + gross).toFixed(3));
          const oldCost = oldWt * Number(existingPool.avgCostPerGram || 0);
          const nextAvg = isFixedInitial && nextWt > 0
            ? Number(((oldCost + totalValueInr) / nextWt).toFixed(2))
            : Number(existingPool.avgCostPerGram || 0);
          await tx.rawMetalStock.update({
            where: { id: existingPool.id },
            data: { balanceGrams: nextWt, avgCostPerGram: nextAvg }
          });
        } else {
          await tx.rawMetalStock.create({
            data: {
              tenantId,
              storeId: storeId || null,
              metalType,
              purity,
              balanceGrams: gross,
              avgCostPerGram: isFixedInitial ? Number((totalValueInr / gross).toFixed(2)) : 0
            }
          });
        }
      } else if (isSale) {
        if (!existingPool || Number(existingPool.balanceGrams || 0) < gross) {
          throw ApiError.badRequest(`Insufficient ${purity} ${metalType} bullion stock (${existingPool?.balanceGrams || 0}g vs ${gross}g)`);
        }
        await tx.rawMetalStock.update({
          where: { id: existingPool.id },
          data: { balanceGrams: Number((Number(existingPool.balanceGrams) - gross).toFixed(3)) }
        });
      }
    }

    const contract = await tx.metalRateContract.create({
      data: {
        tenantId,
        storeId: storeId || null,
        contractNumber,
        contractType: cleanType,
        vendorId,
        dealerId,
        partyName: resolvedPartyName,
        metalType,
        purity,
        grossGrams: gross,
        fineGrams,
        fixedGrams,
        lockedRatePerGram: isFixedInitial ? rate : 0,
        totalValueInr,
        status: isFixedInitial ? 'fixed' : 'open',
        dueDate: dueDate ? new Date(dueDate) : null,
        notes,
        createdById: userId
      }
    });

    // Update dealer fine-gold/INR receivable for B2B sales
    if (dealer && isSale) {
      await tx.wholesaleDealer.update({
        where: { id: dealer.id },
        data: {
          outstandingFineGrams: isFixedInitial
            ? Number(dealer.outstandingFineGrams || 0)
            : Number((Number(dealer.outstandingFineGrams || 0) + fineGrams).toFixed(3)),
          outstandingInr: isFixedInitial
            ? Number((Number(dealer.outstandingInr || 0) + totalValueInr).toFixed(2))
            : Number(dealer.outstandingInr || 0)
        }
      });
    }

    // Immediate accounting & VendorLedger for initially fixed contracts
    if (isFixedInitial && totalValueInr > 0) {
      if (isPurchase) {
        if (vendorId) {
          await vendorLedgerService.recordTransaction(
            {
              tenantId,
              vendorId,
              type: 'credit',
              amount: totalValueInr,
              transactionType: 'purchase',
              referenceId: contract.id,
              notes: `Fixed Rate Metal Purchase ${contractNumber} (${fineGrams}g fine @ ₹${rate}/g)`,
              performedBy: userId
            },
            tx
          );
        }
        if (tx.accountingEntry) {
          await tx.accountingEntry.createMany({
            data: [
              {
                tenantId,
                storeId: storeId || null,
                voucherType: 'PURCHASE',
                voucherNumber: contractNumber,
                accountCode: '1300_INVENTORY',
                accountName: 'Raw Bullion & Metal Inventory',
                debit: totalValueInr,
                credit: 0,
                referenceType: 'MetalRateContract',
                referenceId: contract.id,
                narration: `Fixed Purchase ${contractNumber}`,
                createdById: userId
              },
              {
                tenantId,
                storeId: storeId || null,
                voucherType: 'PURCHASE',
                voucherNumber: contractNumber,
                accountCode: '2001_AP',
                accountName: 'Accounts Payable (Bullion Supplier)',
                debit: 0,
                credit: totalValueInr,
                referenceType: 'MetalRateContract',
                referenceId: contract.id,
                narration: `Payable for ${contractNumber}`,
                createdById: userId
              }
            ]
          });
        }
      } else if (isSale && tx.accountingEntry) {
        await tx.accountingEntry.createMany({
          data: [
            {
              tenantId,
              storeId: storeId || null,
              voucherType: 'SALES',
              voucherNumber: contractNumber,
              accountCode: '1200_AR',
              accountName: 'B2B Dealer Accounts Receivable',
              debit: totalValueInr,
              credit: 0,
              referenceType: 'MetalRateContract',
              referenceId: contract.id,
              narration: `Fixed B2B Sale ${contractNumber} to ${resolvedPartyName}`,
              createdById: userId
            },
            {
              tenantId,
              storeId: storeId || null,
              voucherType: 'SALES',
              voucherNumber: contractNumber,
              accountCode: '4001_SALES',
              accountName: 'B2B Bullion & Wholesale Revenue',
              debit: 0,
              credit: totalValueInr,
              referenceType: 'MetalRateContract',
              referenceId: contract.id,
              narration: `B2B revenue ${contractNumber}`,
              createdById: userId
            }
          ]
        });
      }
    }

    return contract;
  });
};

/**
 * Fix rate on an Open / Unfixed Contract (full or partial tranche in 24K fine grams)
 */
const fixContractRate = async (tenantId, contractId, payload = {}, userId) => {
  const { gramsToFix, ratePerGram } = payload;

  return await prisma.$transaction(async (tx) => {
    const c = await tx.metalRateContract.findFirst({ where: { id: contractId, tenantId } });
    if (!c) throw ApiError.notFound('Metal contract not found');
    if (['fixed', 'settled', 'cancelled'].includes(c.status)) {
      throw ApiError.badRequest(`Contract ${c.contractNumber} is already ${c.status}`);
    }

    const submittedRate = ratePerGram !== undefined && ratePerGram !== null && ratePerGram !== '' ? Number(ratePerGram) : 0;
    const rate = submittedRate > 0 ? submittedRate : Number(c.lockedRatePerGram || 0);
    if (!rate || rate <= 0) {
      throw ApiError.badRequest('Positive ratePerGram is required to fix rate (no locked contract rate found)');
    }

    const remainingUnfixed = Number((Number(c.fineGrams) - Number(c.fixedGrams || 0)).toFixed(3));
    const fixWt = gramsToFix !== undefined ? Number(gramsToFix) : remainingUnfixed;
    if (!fixWt || fixWt <= 0 || fixWt > remainingUnfixed + 0.001) {
      throw ApiError.badRequest(`Invalid gramsToFix (${fixWt}g); unfixed balance is ${remainingUnfixed}g`);
    }

    const trancheValue = Number((fixWt * rate).toFixed(2));
    const nextFixedGrams = Number((Number(c.fixedGrams || 0) + fixWt).toFixed(3));
    const nextTotalValue = Number((Number(c.totalValueInr || 0) + trancheValue).toFixed(2));
    const nextAvgRate = nextFixedGrams > 0 ? Number((nextTotalValue / nextFixedGrams).toFixed(2)) : rate;
    const isFullyFixed = nextFixedGrams >= Number(c.fineGrams) - 0.001;

    const updated = await tx.metalRateContract.update({
      where: { id: c.id },
      data: {
        fixedGrams: nextFixedGrams,
        lockedRatePerGram: nextAvgRate,
        totalValueInr: nextTotalValue,
        status: isFullyFixed ? 'fixed' : 'partially_fixed'
      }
    });

    const isPurchase = c.contractType.endsWith('_PURCHASE');
    if (isPurchase) {
      if (c.vendorId) {
        await vendorLedgerService.recordTransaction(
          {
            tenantId,
            vendorId: c.vendorId,
            type: 'credit',
            amount: trancheValue,
            transactionType: 'purchase',
            referenceId: c.id,
            notes: `Rate Fixation ${c.contractNumber}: ${fixWt}g fine @ ₹${rate}/g`,
            performedBy: userId
          },
          tx
        );
      }
      if (tx.rawMetalStock) {
        const pool = await tx.rawMetalStock.findFirst({
          where: { tenantId, storeId: c.storeId || null, metalType: c.metalType, purity: c.purity }
        });
        if (pool) {
          const prevWt = Number(pool.balanceGrams || 0);
          const prevVal = prevWt * Number(pool.avgCostPerGram || 0);
          const updatedTotalVal = prevVal + trancheValue;
          const nextAvg = prevWt > 0 ? Number((updatedTotalVal / prevWt).toFixed(2)) : rate;
          await tx.rawMetalStock.update({
            where: { id: pool.id },
            data: { avgCostPerGram: nextAvg }
          });
        }
      }
      if (tx.accountingEntry) {
        await tx.accountingEntry.createMany({
          data: [
            {
              tenantId,
              storeId: c.storeId || null,
              voucherType: 'PURCHASE',
              voucherNumber: c.contractNumber,
              accountCode: '1300_INVENTORY',
              accountName: 'Raw Bullion Inventory (Rate Fixed)',
              debit: trancheValue,
              credit: 0,
              referenceType: 'MetalRateContract',
              referenceId: c.id,
              narration: `Rate fixation ${fixWt}g @ ₹${rate}/g (${c.contractNumber})`,
              createdById: userId
            },
            {
              tenantId,
              storeId: c.storeId || null,
              voucherType: 'PURCHASE',
              voucherNumber: c.contractNumber,
              accountCode: '2001_AP',
              accountName: 'Accounts Payable (Vendor Rate Fixed)',
              debit: 0,
              credit: trancheValue,
              referenceType: 'MetalRateContract',
              referenceId: c.id,
              narration: `Payable on rate fixation (${c.contractNumber})`,
              createdById: userId
            }
          ]
        });
      }
    } else {
      if (c.dealerId) {
        const d = await tx.wholesaleDealer.findFirst({ where: { id: c.dealerId, tenantId } });
        if (d) {
          await tx.wholesaleDealer.update({
            where: { id: d.id },
            data: {
              outstandingFineGrams: Number(Math.max(0, Number(d.outstandingFineGrams || 0) - fixWt).toFixed(3)),
              outstandingInr: Number((Number(d.outstandingInr || 0) + trancheValue).toFixed(2))
            }
          });
        }
      }
      if (tx.accountingEntry) {
        let cogsAmt = 0;
        if (tx.rawMetalStock) {
          const pool = await tx.rawMetalStock.findFirst({
            where: { tenantId, storeId: c.storeId || null, metalType: c.metalType, purity: c.purity }
          });
          if (pool && Number(pool.avgCostPerGram || 0) > 0) {
            cogsAmt = Number((fixWt * Number(pool.avgCostPerGram)).toFixed(2));
          }
        }
        const saleRows = [
          {
            tenantId,
            storeId: c.storeId || null,
            voucherType: 'SALES',
            voucherNumber: c.contractNumber,
            accountCode: '1200_AR',
            accountName: 'B2B Dealer Accounts Receivable',
            debit: trancheValue,
            credit: 0,
            referenceType: 'MetalRateContract',
            referenceId: c.id,
            narration: `B2B Rate Fixation ${fixWt}g @ ₹${rate}/g (${c.contractNumber})`,
            createdById: userId
          },
          {
            tenantId,
            storeId: c.storeId || null,
            voucherType: 'SALES',
            voucherNumber: c.contractNumber,
            accountCode: '4001_SALES',
            accountName: 'B2B Bullion & Wholesale Revenue',
            debit: 0,
            credit: trancheValue,
            referenceType: 'MetalRateContract',
            referenceId: c.id,
            narration: `Revenue on rate fixation (${c.contractNumber})`,
            createdById: userId
          }
        ];
        if (cogsAmt > 0) {
          saleRows.push(
            {
              tenantId,
              storeId: c.storeId || null,
              voucherType: 'SALES',
              voucherNumber: c.contractNumber,
              accountCode: '5200_COGS',
              accountName: 'Cost of Bullion Sold',
              debit: cogsAmt,
              credit: 0,
              referenceType: 'MetalRateContract',
              referenceId: c.id,
              narration: `Bullion COGS (${c.contractNumber})`,
              createdById: userId
            },
            {
              tenantId,
              storeId: c.storeId || null,
              voucherType: 'SALES',
              voucherNumber: c.contractNumber,
              accountCode: '1300_INVENTORY',
              accountName: 'Raw Bullion Inventory Sold',
              debit: 0,
              credit: cogsAmt,
              referenceType: 'MetalRateContract',
              referenceId: c.id,
              narration: `Bullion inventory reduction (${c.contractNumber})`,
              createdById: userId
            }
          );
        }
        await tx.accountingEntry.createMany({ data: saleRows });
      }
    }

    return updated;
  });
};

/**
 * Mixed Cash + Fine Gold Settlement on Metal Contract
 */
const settleMetalContract = async (tenantId, contractId, payload = {}, userId) => {
  const {
    cashAmount = 0,
    metalGrams = 0,
    metalPurity = '24K',
    paymentMethod = 'bank',
    utrNumber = null
  } = payload;

  const cashAmt = Number(cashAmount || 0);
  const metalWt = Number(metalGrams || 0);
  if (cashAmt <= 0 && metalWt <= 0) {
    throw ApiError.badRequest('Positive cashAmount or metalGrams is required to settle contract');
  }

  return await prisma.$transaction(async (tx) => {
    const c = await tx.metalRateContract.findFirst({ where: { id: contractId, tenantId } });
    if (!c) throw ApiError.notFound('Metal contract not found');
    if (['settled', 'cancelled'].includes(c.status)) {
      throw ApiError.badRequest(`Contract ${c.contractNumber} is already ${c.status}`);
    }

    const isPurchase = c.contractType.endsWith('_PURCHASE');
    const method = String(paymentMethod || 'bank').toLowerCase();
    let finalUtr = null;
    if (cashAmt > 0 && isNeftOrBankTransfer(method)) {
      finalUtr = await validateAndCheckDuplicateUtr(tx, utrNumber, method.toUpperCase(), tenantId);
    }

    const fineSettledAdd = metalWt > 0 ? Number(toPureGoldGrams(metalWt, metalPurity).toFixed(3)) : 0;

    if (metalWt > 0 && tx.rawMetalStock) {
      const pool = await tx.rawMetalStock.findFirst({
        where: { tenantId, storeId: c.storeId || null, metalType: c.metalType, purity: metalPurity }
      });
      if (isPurchase) {
        // Giving physical bullion to settle supplier metal obligation
        if (!pool || Number(pool.balanceGrams || 0) < metalWt) {
          throw ApiError.badRequest(`Insufficient ${metalPurity} ${c.metalType} stock to settle supplier metal (${pool?.balanceGrams || 0}g vs ${metalWt}g)`);
        }
        await tx.rawMetalStock.update({
          where: { id: pool.id },
          data: { balanceGrams: Number((Number(pool.balanceGrams) - metalWt).toFixed(3)) }
        });
      } else {
        // Receiving physical bullion from B2B dealer against sale contract
        if (pool) {
          await tx.rawMetalStock.update({
            where: { id: pool.id },
            data: { balanceGrams: Number((Number(pool.balanceGrams) + metalWt).toFixed(3)) }
          });
        } else {
          await tx.rawMetalStock.create({
            data: { tenantId, storeId: c.storeId || null, metalType: c.metalType, purity: metalPurity, balanceGrams: metalWt, avgCostPerGram: Number(c.lockedRatePerGram || 0) }
          });
        }
      }
    }

    if (cashAmt > 0) {
      if (method === 'cash' && c.storeId && cashbookService.updateCashbookOnEventPrisma) {
        await cashbookService.updateCashbookOnEventPrisma(c.storeId, cashAmt, 'cash', isPurchase ? 'expense' : 'sale', tx);
      }
      const bankCode = method === 'cash' ? '1001_CASH' : '1002_BANK';
      const bankName = method === 'cash' ? 'Branch Cash in Hand' : 'Branch Bank Account';

      if (isPurchase) {
        if (c.vendorId) {
          await vendorLedgerService.recordTransaction(
            {
              tenantId,
              vendorId: c.vendorId,
              type: 'debit',
              amount: cashAmt,
              transactionType: 'payment',
              referenceId: c.id,
              notes: `Contract Settlement ${c.contractNumber}${finalUtr ? ` UTR:${finalUtr}` : ''}`,
              performedBy: userId
            },
            tx
          );
        }
        if (tx.accountingEntry) {
          await tx.accountingEntry.createMany({
            data: [
              {
                tenantId,
                storeId: c.storeId || null,
                voucherType: 'PAYMENT',
                voucherNumber: c.contractNumber,
                accountCode: '2001_AP',
                accountName: 'Accounts Payable (Vendor Settlement)',
                debit: cashAmt,
                credit: 0,
                referenceType: 'MetalRateContract',
                referenceId: c.id,
                narration: `Settle ${c.contractNumber} (${finalUtr || method})`,
                createdById: userId
              },
              {
                tenantId,
                storeId: c.storeId || null,
                voucherType: 'PAYMENT',
                voucherNumber: c.contractNumber,
                accountCode: bankCode,
                accountName: bankName,
                debit: 0,
                credit: cashAmt,
                referenceType: 'MetalRateContract',
                referenceId: c.id,
                narration: `Contract payout ${c.contractNumber}`,
                createdById: userId
              }
            ]
          });
        }
      } else {
        if (c.dealerId) {
          const d = await tx.wholesaleDealer.findFirst({ where: { id: c.dealerId, tenantId } });
          if (d) {
            await tx.wholesaleDealer.update({
              where: { id: d.id },
              data: {
                outstandingInr: Number(Math.max(0, Number(d.outstandingInr || 0) - cashAmt).toFixed(2)),
                outstandingFineGrams: Number(Math.max(0, Number(d.outstandingFineGrams || 0) - fineSettledAdd).toFixed(3))
              }
            });
          }
        }
        if (tx.accountingEntry) {
          await tx.accountingEntry.createMany({
            data: [
              {
                tenantId,
                storeId: c.storeId || null,
                voucherType: 'RECEIPT',
                voucherNumber: c.contractNumber,
                accountCode: bankCode,
                accountName: bankName,
                debit: cashAmt,
                credit: 0,
                referenceType: 'MetalRateContract',
                referenceId: c.id,
                narration: `B2B receipt for ${c.contractNumber}`,
                createdById: userId
              },
              {
                tenantId,
                storeId: c.storeId || null,
                voucherType: 'RECEIPT',
                voucherNumber: c.contractNumber,
                accountCode: '1200_AR',
                accountName: 'B2B Dealer Accounts Receivable',
                debit: 0,
                credit: cashAmt,
                referenceType: 'MetalRateContract',
                referenceId: c.id,
                narration: `Reduce B2B AR for ${c.contractNumber}`,
                createdById: userId
              }
            ]
          });
        }
      }
    }

    const nextSettledCash = Number((Number(c.settledCashInr || 0) + cashAmt).toFixed(2));
    const nextSettledFine = Number((Number(c.settledFineGrams || 0) + fineSettledAdd).toFixed(3));
    const totalVal = Number(c.totalValueInr || 0);
    const fineRemaining = Math.max(0, Number(c.fineGrams) - Number(c.fixedGrams || 0) - nextSettledFine);
    const cashRemaining = Math.max(0, totalVal - nextSettledCash);
    const isSettled = fineRemaining <= 0.005 && cashRemaining <= 0.5;

    return await tx.metalRateContract.update({
      where: { id: c.id },
      data: {
        settledCashInr: nextSettledCash,
        settledFineGrams: nextSettledFine,
        status: isSettled ? 'settled' : 'partially_settled'
      }
    });
  });
};

const listMetalContracts = async (tenantId, storeId = null, status = null) => {
  return await prisma.metalRateContract.findMany({
    where: {
      tenantId,
      ...(storeId ? { storeId } : {}),
      ...(status ? { status } : {})
    },
    orderBy: { createdAt: 'desc' }
  });
};

// ---------------------------------------------------------
// GOLD METAL LOAN (GML) FINANCING & BULLION REPAYMENT
// ---------------------------------------------------------

const createGoldMetalLoan = async (tenantId, storeId = null, payload = {}, userId) => {
  const {
    lenderName,
    metalType = 'Gold',
    purity = '24K',
    borrowedGrams,
    drawdownRatePerGram,
    interestRatePct = 4.5,
    dueDate = null,
    notes = ''
  } = payload;

  const wt = Number(borrowedGrams);
  const rate = Number(drawdownRatePerGram);
  if (!lenderName || !wt || wt <= 0 || !rate || rate <= 0) {
    throw ApiError.badRequest('lenderName, positive borrowedGrams, and positive drawdownRatePerGram are required');
  }
  const { assertPeriodUnlocked } = require('../accounting/accounting.service');
  await assertPeriodUnlocked(tenantId, new Date());

  const fineGrams = Number(toPureGoldGrams(wt, purity).toFixed(3));
  const principalInr = Number((fineGrams * rate).toFixed(2));

  return await prisma.$transaction(async (tx) => {
    const loanNumber = storeId
      ? await nextBranchDocumentNumber({ tenantId, storeId, docType: 'GML', prefix: 'GML', padLength: 4 })
      : `GML-${Date.now()}`;

    if (tx.rawMetalStock) {
      const pool = await tx.rawMetalStock.findFirst({
        where: { tenantId, storeId: storeId || null, metalType, purity }
      });
      if (pool) {
        const oldWt = Number(pool.balanceGrams || 0);
        const newWt = Number((oldWt + wt).toFixed(3));
        const newAvg = Number(((oldWt * Number(pool.avgCostPerGram || 0) + principalInr) / newWt).toFixed(2));
        await tx.rawMetalStock.update({
          where: { id: pool.id },
          data: { balanceGrams: newWt, avgCostPerGram: newAvg }
        });
      } else {
        await tx.rawMetalStock.create({
          data: { tenantId, storeId: storeId || null, metalType, purity, balanceGrams: wt, avgCostPerGram: Number((principalInr / wt).toFixed(2)) }
        });
      }
    }

    const loan = await tx.goldMetalLoan.create({
      data: {
        tenantId,
        storeId: storeId || null,
        loanNumber,
        lenderName: String(lenderName).trim(),
        metalType,
        purity,
        borrowedGrams: wt,
        borrowedFineGrams: fineGrams,
        drawdownRatePerGram: rate,
        principalValueInr: principalInr,
        interestRatePct: Number(interestRatePct || 4.5),
        dueDate: dueDate ? new Date(dueDate) : null,
        status: 'active',
        notes,
        createdById: userId
      }
    });

    if (tx.accountingEntry) {
      await tx.accountingEntry.createMany({
        data: [
          {
            tenantId,
            storeId: storeId || null,
            voucherType: 'JOURNAL',
            voucherNumber: loanNumber,
            accountCode: '1300_INVENTORY',
            accountName: 'Raw Bullion Inventory (GML Drawdown)',
            debit: principalInr,
            credit: 0,
            referenceType: 'GoldMetalLoan',
            referenceId: loan.id,
            narration: `GML ${loanNumber} drawdown ${wt}g ${purity} from ${lenderName}`,
            createdById: userId
          },
          {
            tenantId,
            storeId: storeId || null,
            voucherType: 'JOURNAL',
            voucherNumber: loanNumber,
            accountCode: '2310_GOLD_METAL_LOAN',
            accountName: 'Gold Metal Loan Liability (GML)',
            debit: 0,
            credit: principalInr,
            referenceType: 'GoldMetalLoan',
            referenceId: loan.id,
            narration: `GML liability (${loanNumber})`,
            createdById: userId
          }
        ]
      });
    }

    return loan;
  });
};

const repayGoldMetalLoan = async (tenantId, loanId, payload = {}, userId) => {
  const { repayGrams = 0, cashPrincipalInr = 0, interestPaidInr = 0, paymentMethod = 'bank', notes = '' } = payload;
  const wt = Number(repayGrams || 0);
  const cashPrin = Number(cashPrincipalInr || 0);
  const interest = Number(interestPaidInr || 0);
  if (wt <= 0 && cashPrin <= 0 && interest <= 0) {
    throw ApiError.badRequest('Positive repayGrams, cashPrincipalInr, or interestPaidInr is required');
  }

  return await prisma.$transaction(async (tx) => {
    const loan = await tx.goldMetalLoan.findFirst({ where: { id: loanId, tenantId } });
    if (!loan) throw ApiError.notFound('Gold Metal Loan not found');
    if (loan.status === 'closed') throw ApiError.badRequest(`Loan ${loan.loanNumber} is already closed`);

    const fineRepaidAdd = wt > 0 ? Number(toPureGoldGrams(wt, loan.purity).toFixed(3)) : 0;
    const remainingFine = Math.max(0, Number(loan.borrowedFineGrams) - Number(loan.repaidFineGrams || 0));
    if (fineRepaidAdd > remainingFine + 0.005) {
      throw ApiError.badRequest(`Repay metal (${fineRepaidAdd}g) exceeds remaining GML balance (${remainingFine}g)`);
    }

    const bankCode = paymentMethod === 'cash' ? '1001_CASH' : '1002_BANK';
    const bankName = paymentMethod === 'cash' ? 'Branch Cash in Hand' : 'Branch Bank Account';
    const acctRows = [];

    if (wt > 0 && tx.rawMetalStock) {
      const pool = await tx.rawMetalStock.findFirst({
        where: { tenantId, storeId: loan.storeId || null, metalType: loan.metalType, purity: loan.purity }
      });
      if (!pool || Number(pool.balanceGrams || 0) < wt) {
        throw ApiError.badRequest(`Insufficient ${loan.purity} bullion stock to repay GML (${pool?.balanceGrams || 0}g vs ${wt}g)`);
      }
      await tx.rawMetalStock.update({
        where: { id: pool.id },
        data: { balanceGrams: Number((Number(pool.balanceGrams) - wt).toFixed(3)) }
      });

      const metalLiabilityVal = Number((fineRepaidAdd * Number(loan.drawdownRatePerGram || 0)).toFixed(2));
      const metalInvCost = Number((wt * Number(pool.avgCostPerGram || loan.drawdownRatePerGram || 0)).toFixed(2));
      if (metalLiabilityVal > 0 || metalInvCost > 0) {
        const diff = Number((metalLiabilityVal - metalInvCost).toFixed(2));
        acctRows.push(
          { accountCode: '2310_GOLD_METAL_LOAN', accountName: 'Gold Metal Loan Liability (GML)', debit: metalLiabilityVal || metalInvCost, credit: 0 },
          { accountCode: '1300_INVENTORY', accountName: 'Raw Bullion Returned to GML Lender', debit: 0, credit: metalInvCost || metalLiabilityVal }
        );
        if (Math.abs(diff) > 0.01 && metalLiabilityVal > 0 && metalInvCost > 0) {
          if (diff > 0) {
            acctRows.push({ accountCode: '4210_METAL_RATE_GAIN', accountName: 'Gold Rate Fluctuation Gain (GML)', debit: 0, credit: diff });
          } else {
            acctRows.push({ accountCode: '5210_METAL_RATE_VARIANCE', accountName: 'Gold Rate Fluctuation Loss (GML)', debit: Math.abs(diff), credit: 0 });
          }
        }
      }
    }

    if (cashPrin > 0) {
      acctRows.push(
        { accountCode: '2310_GOLD_METAL_LOAN', accountName: 'Gold Metal Loan Cash Settlement', debit: cashPrin, credit: 0 },
        { accountCode: bankCode, accountName: bankName, debit: 0, credit: cashPrin }
      );
    }
    if (interest > 0) {
      acctRows.push(
        { accountCode: '5300_INTEREST_EXPENSE', accountName: 'GML Interest & Financing Charges', debit: interest, credit: 0 },
        { accountCode: bankCode, accountName: bankName, debit: 0, credit: interest }
      );
    }

    if ((cashPrin + interest) > 0 && paymentMethod === 'cash' && loan.storeId && cashbookService.updateCashbookOnEventPrisma) {
      await cashbookService.updateCashbookOnEventPrisma(loan.storeId, cashPrin + interest, 'cash', 'expense', tx);
    }

    if (acctRows.length > 0 && tx.accountingEntry) {
      await tx.accountingEntry.createMany({
        data: acctRows.map((a) => ({
          tenantId,
          storeId: loan.storeId || null,
          voucherType: 'PAYMENT',
          voucherNumber: loan.loanNumber,
          accountCode: a.accountCode,
          accountName: a.accountName,
          debit: a.debit,
          credit: a.credit,
          referenceType: 'GoldMetalLoan',
          referenceId: loan.id,
          narration: `GML repayment ${loan.loanNumber} ${notes ? `(${notes})` : ''}`,
          createdById: userId
        }))
      });
    }

    const cashEquivalentFine = cashPrin > 0 && Number(loan.drawdownRatePerGram) > 0
      ? Number((cashPrin / Number(loan.drawdownRatePerGram)).toFixed(3))
      : 0;
    const nextRepaidFine = Number((Number(loan.repaidFineGrams || 0) + fineRepaidAdd + cashEquivalentFine).toFixed(3));
    const isClosed = nextRepaidFine >= Number(loan.borrowedFineGrams) - 0.01;

    return await tx.goldMetalLoan.update({
      where: { id: loan.id },
      data: {
        repaidFineGrams: Math.min(Number(loan.borrowedFineGrams), nextRepaidFine),
        repaidInterestInr: Number((Number(loan.repaidInterestInr || 0) + interest).toFixed(2)),
        status: isClosed ? 'closed' : 'partially_repaid'
      }
    });
  });
};

const listGoldMetalLoans = async (tenantId, storeId = null) => {
  return await prisma.goldMetalLoan.findMany({
    where: { tenantId, ...(storeId ? { storeId } : {}) },
    orderBy: { createdAt: 'desc' }
  });
};

module.exports = {
  CONTRACT_TYPES,
  createWholesaleDealer,
  listWholesaleDealers,
  updateWholesaleDealer,
  createMetalContract,
  fixContractRate,
  settleMetalContract,
  listMetalContracts,
  createGoldMetalLoan,
  repayGoldMetalLoan,
  listGoldMetalLoans
};
