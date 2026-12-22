const prisma = require('../../config/prisma');
const { Prisma } = require('@prisma/client');
const Decimal = Prisma.Decimal;
const loyaltyService = require('../user/loyalty.service');
const inventoryService = require('../product/inventory.service');
const cashbookService = require('../accounting/cashbook.service');
const ledgerService = require('../accounting/customer-ledger.service');
const { sendEmail } = require('../../jobs/email.job');
const { generatePOSBillEmail } = require('../../utils/emailTemplates');
const pricingService = require('../product/pricing.service');
const { validateAndCheckDuplicateUtr, findDuplicateUtr } = require('../../utils/utrValidator');
const { generateInvoiceNumber } = require('../../utils/invoiceNumberGenerator');
const { nextBranchDocumentNumber, buildBusinessSnapshot } = require('../../utils/businessSnapshot');
const { assertPeriodUnlocked } = require('../accounting/accounting.service');
const ApiError = require('../../utils/ApiError');

const { parseKarat, toPureGoldGrams, convertGoldQuantity } = require('../../utils/purityHelper');

const MAX_RETRIES = 3;

const toDecimal = (val, def = 0) => {
    if (val === null || val === undefined || val === '') return new Decimal(def);
    try {
        return new Decimal(val);
    } catch {
        return new Decimal(def);
    }
};

const decimalMin = (a, b) => {
    const da = toDecimal(a);
    const db = toDecimal(b);
    return da.lte(db) ? da : db;
};

const decimalMax = (a, b) => {
    const da = toDecimal(a);
    const db = toDecimal(b);
    return da.gte(db) ? da : db;
};

const roundTo2 = (num) => Math.round((Number(num) + Number.EPSILON) * 100) / 100;
const roundTo3 = (num) => Math.round((Number(num) + Number.EPSILON) * 1000) / 1000;
const roundTo4 = (num) => Math.round((Number(num) + Number.EPSILON) * 10000) / 10000;
const roundTo6 = (num) => Math.round((Number(num) + Number.EPSILON) * 1000000) / 1000000;

/**
 * Calculate the exact price of a POS cart based on live rates and dynamic credit memo rate locking
 */
const calculateCartPrice = async (items, storeId, lockedGoldRate = null, creditMemoRef = null, schemeRef = null, tenantId = null) => {
    let cartGrossSubtotal = new Decimal(0);
    let cartSubtotal = new Decimal(0);
    let cartGst = new Decimal(0);
    let cartTotal = new Decimal(0);
    const calculatedItems = [];

    // 1. Resolve active Credit Memos (supports single ID, array of IDs, or comma-separated string)
    let memoLookupIds = [];
    if (Array.isArray(creditMemoRef)) {
        memoLookupIds = creditMemoRef.map(id => String(id).trim()).filter(Boolean);
    } else if (typeof creditMemoRef === 'string' && creditMemoRef.trim()) {
        memoLookupIds = creditMemoRef.split(',').map(id => id.trim()).filter(Boolean);
    } else if (typeof lockedGoldRate === 'string' && isNaN(Number(lockedGoldRate)) && lockedGoldRate.trim()) {
        memoLookupIds = [lockedGoldRate.trim()];
    }

    let activeMemos = [];
    if (memoLookupIds.length > 0) {
        const foundMemos = await prisma.creditMemo.findMany({
            where: {
                ...(tenantId ? { tenantId } : {}),
                OR: [
                    { memoId: { in: memoLookupIds } },
                    { id: { in: memoLookupIds } }
                ],
                status: { not: 'cancelled' }
            },
            orderBy: { createdAt: 'asc' }
        });

        for (const m of foundMemos) {
            if (m && !activeMemos.some(am => am.id === m.id)) {
                const refPurity = m.referencePurity || m.exchangePurity || '22K';
                const rate = toDecimal(m.lockedGoldRate || 0);
                const balance = toDecimal(m.balance || 0);
                let grams = new Decimal(0);
                if (m.remainingGrams !== null && m.remainingGrams !== undefined) {
                    grams = toDecimal(m.remainingGrams);
                } else if (m.lockedGrams !== null && m.lockedGrams !== undefined) {
                    grams = toDecimal(m.lockedGrams);
                } else if (rate.gt(0)) {
                    grams = balance.dividedBy(rate);
                }

                if (grams.gt(0) && rate.gt(0) && balance.gt(0)) {
                    const refKarat = toDecimal(parseKarat(refPurity));
                    const pureGrams = grams.times(refKarat).dividedBy(24);
                    const origAmt = toDecimal(m.originalAmount || balance);
                    activeMemos.push({
                        id: m.id,
                        memoId: m.memoId,
                        referencePurity: refPurity,
                        refKarat: refKarat,
                        lockedRate: rate,
                        balance: balance,
                        originalAmount: origAmt,
                        initialGrams: grams,
                        availableGrams: new Decimal(grams),
                        initialPureGrams: pureGrams,
                        availablePureGold: new Decimal(pureGrams),
                        consumedGrams: new Decimal(0),
                        consumedValue: new Decimal(0),
                        createdAt: m.createdAt
                    });
                }
            }
        }
    }

    // Fallback for manual legacy rate override without memo
    if (activeMemos.length === 0 && lockedGoldRate && !isNaN(Number(lockedGoldRate)) && Number(lockedGoldRate) > 0) {
        const legacyRate = toDecimal(lockedGoldRate);
        const legacyGrams = new Decimal(999999);
        const legacyPureGrams = legacyGrams.times(22).dividedBy(24);
        activeMemos.push({
            id: 'legacy-override',
            memoId: 'Rate Override',
            referencePurity: '22K',
            refKarat: new Decimal(22),
            lockedRate: legacyRate,
            balance: new Decimal(999999999),
            initialGrams: legacyGrams,
            availableGrams: new Decimal(legacyGrams),
            initialPureGrams: legacyPureGrams,
            availablePureGold: new Decimal(legacyPureGrams),
            consumedGrams: new Decimal(0),
            consumedValue: new Decimal(0)
        });
    }

    // 2. Resolve active Schemes (supports single ID, array of IDs, or comma-separated string)
    let schemeLookupIds = [];
    if (Array.isArray(schemeRef)) {
        schemeLookupIds = schemeRef.map(id => String(id).trim()).filter(Boolean);
    } else if (typeof schemeRef === 'string' && schemeRef.trim()) {
        schemeLookupIds = schemeRef.split(',').map(id => id.trim()).filter(Boolean);
    }

    let activeSchemes = [];
    if (schemeLookupIds.length > 0) {
        const foundSchemes = await prisma.scheme.findMany({
            where: {
                ...(tenantId ? { tenantId } : {}),
                OR: [
                    { schemeId: { in: schemeLookupIds } },
                    { id: { in: schemeLookupIds } }
                ],
                status: { notIn: ['closed', 'cancelled'] }
            },
            orderBy: { createdAt: 'asc' }
        });

        for (const s of foundSchemes) {
            const monthlyInst = toDecimal(s.monthlyInstallment || 1);
            const totalPaid = toDecimal(s.totalPaid || 0);
            const totalMonths = Number(s.totalMonths || 11);
            const paidInstallmentCount = Math.min(totalMonths, Math.floor(totalPaid.dividedBy(monthlyInst.gt(0) ? monthlyInst : 1).toNumber()));

            const enrollmentDate = new Date(s.startDate || s.createdAt);
            const daysSinceEnrollment = Math.floor((new Date() - enrollmentDate) / (1000 * 60 * 60 * 24));

            // Strict Non-Overlapping Duration Tiers
            let isFullTenure = false;
            let isHalfTenure = false;
            let isPast365Days = false;
            let isUnder6Months = false;

            if (s.status === 'matured' || s.status === 'completed' || (daysSinceEnrollment >= 330 && daysSinceEnrollment <= 365 && paidInstallmentCount >= totalMonths)) {
                isFullTenure = true;
            } else if (daysSinceEnrollment > 365) {
                isPast365Days = true;
            } else if (daysSinceEnrollment >= 180 && daysSinceEnrollment < 330 && paidInstallmentCount >= Math.ceil(totalMonths / 2)) {
                isHalfTenure = true;
            } else {
                isUnder6Months = true;
            }

            let metadata = {};
            try {
                if (s.notes && s.notes.trim().startsWith('{')) {
                    metadata = JSON.parse(s.notes);
                }
            } catch (e) { }

            let makingDiscountPercent = 0;
            let diamondDiscountPercent = 0;
            let diamondMakingDiscountPercent = 0;

            if (s.schemeType === 'GOLD') {
                if (isFullTenure) makingDiscountPercent = Number(metadata.goldMakingDiscountFull || metadata.goldMakingDiscountUpToFull || 100);
                else if (isHalfTenure) makingDiscountPercent = Number(metadata.goldMakingDiscountUpToHalf || 50);
                else makingDiscountPercent = 0;
            } else if (s.schemeType === 'DIAMOND') {
                if (isFullTenure) {
                    diamondDiscountPercent = Number(metadata.diamondFlatDiscountFull || 40);
                    diamondMakingDiscountPercent = Number(metadata.diamondMakingFlatDiscountFull || metadata.diamondMakingDiscountFull || 40);
                } else if (isHalfTenure) {
                    diamondDiscountPercent = Number(metadata.diamondFlatDiscountHalf || 20);
                    diamondMakingDiscountPercent = Number(metadata.diamondMakingFlatDiscountHalf || metadata.diamondMakingDiscountHalf || 20);
                }
            }

            const totalAccum = toDecimal(s.accumulatedGrams || 0);
            const alreadyRedeemed = toDecimal(s.redeemedGrams || 0);
            const availableGrams = s.remainingGrams != null ? toDecimal(s.remainingGrams) : decimalMax(0, totalAccum.minus(alreadyRedeemed));

            activeSchemes.push({
                id: s.id,
                schemeId: s.schemeId,
                schemeType: s.schemeType,
                purity: s.purity || '22K',
                refKarat: toDecimal(parseKarat(s.purity || '22K')),
                initialGrams: availableGrams,
                availableGrams: new Decimal(availableGrams),
                consumedGrams: new Decimal(0),
                consumedValue: new Decimal(0),
                daysSinceEnrollment,
                makingDiscountPercent,
                diamondDiscountPercent,
                diamondMakingDiscountPercent
            });
        }
    }

    let totalLockedGoldValue = new Decimal(0);
    let totalCustomerSavings = new Decimal(0);

    // 3. Pre-scan all items to classify products and calculate cart pure gold requirements (Pass 1)
    const preparedItems = [];
    let totalCartPureGoldRequirement = new Decimal(0);

    for (const item of items) {
        const lookupId = item.productId || item.product || item.id || null;
        const lookupCode = item.sku || item.huid || null;
        const orClauses = [];
        if (lookupId) orClauses.push({ id: lookupId });
        if (lookupCode) {
            orClauses.push({ sku: lookupCode }, { huid: lookupCode });
        }
        const productData = orClauses.length > 0
            ? await prisma.product.findFirst({
                where: {
                    ...(tenantId ? { tenantId } : {}),
                    deletedAt: null,
                    OR: orClauses
                },
                include: { metalDetails: true, stoneDetails: true }
            })
            : null;

        if (!productData) {
            throw require('../../utils/ApiError').notFound(`Product not found for SKU/ID: ${lookupCode || lookupId}`);
        }

        const metalDetails = productData.metalDetails;
        const stoneDetails = productData.stoneDetails;
        const grossWeight = metalDetails?.grossWeight ? Number(metalDetails.grossWeight) : (productData.grossWeight ? Number(productData.grossWeight) : 0);
        let totalStoneWeight = 0;
        let dynamicStoneValue = 0;
        let hasDiamonds = false;

        // 1. Calculate Stone Weight and Value
        if (stoneDetails && stoneDetails.length > 0) {
            for (let stone of stoneDetails) {
                let caratVal = stone.carat ? parseFloat(stone.carat) : 0;
                if (caratVal > 0) {
                    stone.netWeight = roundTo3(caratVal * 0.200);
                }
                const stoneWeightGrams = stone.netWeight ? Number(stone.netWeight) : 0;
                totalStoneWeight += stoneWeightGrams;

                let rate = stone.rate ? Number(stone.rate) : 0;
                if (String(stone.stoneType || '').trim().toLowerCase() === 'diamond') {
                    hasDiamonds = true;
                    const query = {
                        ...(tenantId ? { tenantId } : {}),
                        cut: stone.cut || 'All',
                        color: stone.color || 'All',
                        clarity: stone.clarity || 'All'
                    };
                    let diamondRateDoc = await prisma.diamondRate.findFirst({
                        where: query,
                        orderBy: { effectiveDate: 'desc' }
                    });
                    if (!diamondRateDoc) {
                        diamondRateDoc = await prisma.diamondRate.findFirst({
                            where: { ...(tenantId ? { tenantId } : {}), cut: 'All', color: 'All', clarity: 'All' },
                            orderBy: { effectiveDate: 'desc' }
                        });
                    }
                    if (diamondRateDoc) {
                        rate = Number(diamondRateDoc.ratePerCarat);
                    }
                    const calculationCarat = caratVal > 0 ? caratVal : (stoneWeightGrams / 0.200);
                    dynamicStoneValue += calculationCarat * rate;
                } else {
                    if (caratVal > 0) {
                        dynamicStoneValue += caratVal * rate;
                    } else {
                        dynamicStoneValue += stoneWeightGrams * rate;
                    }
                }
            }
        }

        const manualStoneCharges = productData.stoneCharges ? Number(productData.stoneCharges) : 0;
        let stoneValue = roundTo2(dynamicStoneValue > 0 ? dynamicStoneValue : manualStoneCharges);

        const activeDiamondScheme = activeSchemes.find(s => s.schemeType === 'DIAMOND' && s.diamondDiscountPercent > 0);
        let diamondDiscountAmount = 0;
        if (activeDiamondScheme && stoneValue > 0 && hasDiamonds) {
            diamondDiscountAmount = roundTo2(stoneValue * (activeDiamondScheme.diamondDiscountPercent / 100));
            stoneValue = Math.max(0, roundTo2(stoneValue - diamondDiscountAmount));
        }

        // 2. Authoritative Product Classification:
        // Case A (Gold-only)
        // Case B (Diamond-only: eligibleGoldWeight = 0, Credit Memo allocation = 0, Diamond value unchanged)
        // Case C (Gold jewellery containing diamonds: eligibleGoldWeight = net metal weight, diamond value separate)
        const hasMetal = Boolean(metalDetails && metalDetails.metalType);
        const rawMetalType = hasMetal ? String(metalDetails.metalType).trim().toLowerCase() : '';
        const isGoldMetal = ['gold', 'rose_gold', 'white_gold', 'two_tone'].includes(rawMetalType);
        const isSilverOrPlatinum = rawMetalType === 'silver' || rawMetalType === 'platinum';
        const isPreciousMetal = isGoldMetal || isSilverOrPlatinum;
        const productPurity = (hasMetal && metalDetails.purity) ? String(metalDetails.purity).trim() : (isGoldMetal ? '22K' : '');
        const prodKarat = toDecimal(parseKarat(productPurity));

        let netWeight = 0;
        let eligibleGoldWeight = new Decimal(0);
        let productPureGoldReq = new Decimal(0);

        if (isPreciousMetal) {
            if (metalDetails?.netWeight && Number(metalDetails.netWeight) > 0) {
                netWeight = Number(metalDetails.netWeight);
            } else if (grossWeight > 0) {
                netWeight = roundTo3(Math.max(0, grossWeight - totalStoneWeight));
            }
            if (isGoldMetal) {
                const qty = Number(item.quantity) || 1;
                eligibleGoldWeight = toDecimal(netWeight).times(qty);
                productPureGoldReq = eligibleGoldWeight.times(prodKarat).dividedBy(24);
                totalCartPureGoldRequirement = totalCartPureGoldRequirement.plus(productPureGoldReq);
            }
        } else {
            // Diamond-only or artificial: eligible gold weight is strictly ZERO!
            netWeight = 0;
            eligibleGoldWeight = new Decimal(0);
            productPureGoldReq = new Decimal(0);
        }

        // Fetch latest live approved rate for this product's metal & purity
        let currentPurityRate = toDecimal(0);
        if (isGoldMetal) {
            const currentRateDoc = await prisma.goldRate.findFirst({
                where: {
                    ...(tenantId ? { tenantId } : {}),
                    metal: 'gold',
                    purity: {
                        equals: productPurity,
                        mode: 'insensitive'
                    }
                },
                orderBy: [
                    { effectiveDate: 'desc' },
                    { createdAt: 'desc' }
                ]
            });

            if (currentRateDoc) {
                currentPurityRate = toDecimal(currentRateDoc.ratePerGram);
            } else {
                const base22k = await prisma.goldRate.findFirst({
                    where: { ...(tenantId ? { tenantId } : {}), metal: 'gold', purity: { equals: '22K', mode: 'insensitive' } },
                    orderBy: [{ effectiveDate: 'desc' }, { createdAt: 'desc' }]
                });
                if (base22k) {
                    currentPurityRate = toDecimal(base22k.ratePerGram).times(prodKarat).dividedBy(22);
                }
            }
        } else if (isSilverOrPlatinum) {
            const currentRateDoc = await prisma.goldRate.findFirst({
                where: {
                    ...(tenantId ? { tenantId } : {}),
                    metal: rawMetalType,
                    purity: {
                        equals: productPurity,
                        mode: 'insensitive'
                    }
                },
                orderBy: [
                    { effectiveDate: 'desc' },
                    { createdAt: 'desc' }
                ]
            });
            if (!currentRateDoc) {
                throw new ApiError(400, `Missing ${rawMetalType.toUpperCase()} rate for purity "${productPurity}". Please configure it in Metal Rates.`);
            }
            currentPurityRate = toDecimal(currentRateDoc.ratePerGram);
        }

        preparedItems.push({
            item,
            productData,
            metalDetails,
            stoneDetails,
            grossWeight,
            totalStoneWeight,
            stoneValue,
            hasDiamonds,
            isGoldMetal,
            rawMetalType,
            productPurity,
            prodKarat,
            netWeight,
            eligibleGoldWeight,
            productPureGoldReq,
            currentPurityRate,
            qty: Number(item.quantity) || 1
        });
    }

    // 4. Sort Prepared Items: High-Karat eligible gold jewellery first (22K -> 18K -> 14K; 24K excluded), then non-eligible/non-gold items
    preparedItems.forEach((p, idx) => { p.originalIndex = idx; });
    preparedItems.sort((a, b) => {
        const aGold = (a.isGoldMetal && a.eligibleGoldWeight.gt(0) && a.prodKarat.lte(22)) ? a.prodKarat.toNumber() : -1;
        const bGold = (b.isGoldMetal && b.eligibleGoldWeight.gt(0) && b.prodKarat.lte(22)) ? b.prodKarat.toNumber() : -1;
        if (bGold !== aGold) return bGold - aGold;
        return a.originalIndex - b.originalIndex;
    });

    for (const m of activeMemos) {
        if (!m.availablePureGold) {
            m.availablePureGold = m.availableGrams.times(m.refKarat).dividedBy(24);
        }
    }

    // 5. Calculate Line Items with High-Karat First Allocation & Multi-Memo FIFO Consumption (Pass 2)
    for (const pItem of preparedItems) {
        const { item, productData, grossWeight, netWeight, stoneValue, hasDiamonds, isGoldMetal, productPurity, prodKarat, eligibleGoldWeight, currentPurityRate, qty } = pItem;
        const totalItemGoldWeight = eligibleGoldWeight;

        let metalValue = new Decimal(0);
        let rateUsed = currentPurityRate.toNumber();
        let appliedProductGrams = new Decimal(0);
        let remainingProductGrams = new Decimal(totalItemGoldWeight);
        let lockedPortionValue = new Decimal(0);
        let remainingPortionValue = new Decimal(0);
        let itemSavings = new Decimal(0);
        const itemConsumedBreakdown = [];

        // Apply Credit Memo allocation: Only 22K and below (22K -> 18K -> 14K); 24K is excluded
        if (isGoldMetal && totalItemGoldWeight.gt(0) && prodKarat.lte(22) && activeMemos.some(m => m.availablePureGold && m.availablePureGold.gt(0))) {
            let neededPureGold = new Decimal(pItem.productPureGoldReq);

            for (const memo of activeMemos) {
                if (memo.availablePureGold.lte(0) || neededPureGold.lte(0)) continue;

                const fundPureGold = decimalMin(memo.availablePureGold, neededPureGold);
                if (fundPureGold.lte(0)) continue;

                memo.availablePureGold = decimalMax(0, memo.availablePureGold.minus(fundPureGold));
                neededPureGold = decimalMax(0, neededPureGold.minus(fundPureGold));

                // Converted reference grams from this memo:
                const refGramsConsumed = decimalMin(memo.availableGrams, fundPureGold.times(24).dividedBy(memo.refKarat));
                memo.availableGrams = decimalMax(0, memo.availableGrams.minus(refGramsConsumed));
                if (memo.availableGrams.lte(0.0001)) {
                    memo.availableGrams = new Decimal(0);
                    memo.availablePureGold = new Decimal(0);
                }
                memo.consumedGrams = memo.consumedGrams.plus(refGramsConsumed);

                // Converted product grams covered:
                const applyGrams = fundPureGold.times(24).dividedBy(prodKarat);

                const memoPortionValue = refGramsConsumed.times(memo.lockedRate);
                memo.consumedValue = memo.consumedValue.plus(memoPortionValue);

                lockedPortionValue = lockedPortionValue.plus(memoPortionValue);
                appliedProductGrams = appliedProductGrams.plus(applyGrams);

                const effectiveKaratRate = Number((memo.lockedRate.times(prodKarat).dividedBy(memo.refKarat)).toFixed(2));

                itemConsumedBreakdown.push({
                    memoId: memo.memoId,
                    referencePurity: memo.referencePurity,
                    lockedRate: Number(memo.lockedRate.toFixed(2)),
                    effectiveKaratRate: effectiveKaratRate,
                    appliedProductGrams: Number(applyGrams.toFixed(6)),
                    consumedRefGrams: Number(refGramsConsumed.toFixed(6)),
                    portionValue: Number(memoPortionValue.toFixed(2))
                });
            }

            remainingProductGrams = decimalMax(0, totalItemGoldWeight.minus(appliedProductGrams));
            remainingPortionValue = remainingProductGrams.times(currentPurityRate);
            metalValue = lockedPortionValue.plus(remainingPortionValue);

            const fullValueAtTodayRate = totalItemGoldWeight.times(currentPurityRate);
            itemSavings = decimalMax(0, fullValueAtTodayRate.minus(metalValue));
            totalCustomerSavings = totalCustomerSavings.plus(itemSavings);
            totalLockedGoldValue = totalLockedGoldValue.plus(lockedPortionValue);

            rateUsed = totalItemGoldWeight.gt(0)
                ? Number(metalValue.dividedBy(totalItemGoldWeight).toFixed(2))
                : currentPurityRate.toNumber();
        } else if (isGoldMetal && totalItemGoldWeight.gt(0)) {
            metalValue = totalItemGoldWeight.times(currentPurityRate);
            remainingPortionValue = metalValue;
            rateUsed = currentPurityRate.toNumber();
        } else {
            // Diamond-only or non-gold: metal value is 0!
            metalValue = new Decimal(0);
            remainingPortionValue = new Decimal(0);
            rateUsed = 0;
        }

        // Apply Gold Scheme: Deduct saved gold weight directly, charge rest gold at today's rate
        let schemeGoldDeductedGrams = new Decimal(0);
        let schemeItemBreakdown = [];

        if (isGoldMetal && activeSchemes.some(s => s.schemeType === 'GOLD' && s.availableGrams.gt(0)) && remainingProductGrams.gt(0)) {
            let itemWeightNeeded = new Decimal(remainingProductGrams);

            for (const sch of activeSchemes.filter(s => s.schemeType === 'GOLD')) {
                if (sch.availableGrams.lte(0) || itemWeightNeeded.lte(0)) continue;

                const coverableProductGrams = sch.availableGrams.times(sch.refKarat).dividedBy(prodKarat);
                const applyGrams = decimalMin(coverableProductGrams, itemWeightNeeded);
                if (applyGrams.lte(0)) continue;

                const refGramsConsumed = applyGrams.times(prodKarat).dividedBy(sch.refKarat);
                sch.availableGrams = decimalMax(0, sch.availableGrams.minus(refGramsConsumed));
                sch.consumedGrams = sch.consumedGrams.plus(refGramsConsumed);

                schemeGoldDeductedGrams = schemeGoldDeductedGrams.plus(applyGrams);
                itemWeightNeeded = decimalMax(0, itemWeightNeeded.minus(applyGrams));

                const savedGoldValue = applyGrams.times(currentPurityRate);
                sch.consumedValue = sch.consumedValue.plus(savedGoldValue);

                schemeItemBreakdown.push({
                    schemeId: sch.schemeId,
                    schemeType: 'GOLD',
                    purity: sch.purity,
                    appliedProductGrams: Number(applyGrams.toFixed(6)),
                    consumedRefGrams: Number(refGramsConsumed.toFixed(6)),
                    savedGoldValue: Number(savedGoldValue.toFixed(2)),
                    makingDiscountPercent: sch.makingDiscountPercent
                });
            }

            remainingProductGrams = itemWeightNeeded; // Rest Gold
            remainingPortionValue = remainingProductGrams.times(currentPurityRate); // Rest Gold @ Today Rate
            metalValue = lockedPortionValue.plus(remainingPortionValue);

            const savedGoldSavings = schemeGoldDeductedGrams.times(currentPurityRate);
            itemSavings = decimalMax(0, itemSavings.plus(savedGoldSavings));
            totalCustomerSavings = totalCustomerSavings.plus(savedGoldSavings);

            if (totalItemGoldWeight.gt(0)) {
                rateUsed = Number(metalValue.dividedBy(totalItemGoldWeight).toFixed(2));
            }
        }

        // 6. Calculate Making Charges & Apply Discount
        // STRICT USER RULE: Making charge is calculated on GROSS WEIGHT ONLY when a scheme is applied!
        const isSchemeActive = activeSchemes.length > 0 || schemeItemBreakdown.length > 0;
        const weightForMaking = isSchemeActive ? (grossWeight > 0 ? grossWeight : netWeight) : netWeight;
        const weightForMakingBasis = isSchemeActive ? 'gross' : 'net';

        const unitQty = Math.max(1, Number(item.quantity) || 1);
        const lineStoneValue = roundTo2(stoneValue * unitQty);
        const weightForMakingTotal = toDecimal(weightForMaking).times(unitQty);

        let makingValue = new Decimal(0);
        let makingCharges = productData.makingCharges ? Number(productData.makingCharges) : (productData.makingCharge ? Number(productData.makingCharge) : 0);
        const makingPercentage = productData.makingPercentage ? Number(productData.makingPercentage) : 0;

        if (makingPercentage > 0 && rateUsed > 0) {
            if (productData.makingChargeType === 'per_gram') {
                makingCharges = roundTo2((makingPercentage / 100) * rateUsed);
                makingValue = toDecimal(makingCharges).times(weightForMakingTotal);
            } else {
                makingValue = metalValue.times(makingPercentage).dividedBy(100);
                makingCharges = roundTo2(makingValue.toNumber());
            }
        } else if (productData.makingChargeType === 'per_gram') {
            makingValue = toDecimal(makingCharges).times(weightForMakingTotal);
        } else {
            makingValue = toDecimal(makingCharges).times(unitQty);
        }

        let schemeMakingDiscountPercent = 0;
        if (schemeItemBreakdown.length > 0) {
            schemeMakingDiscountPercent = schemeItemBreakdown[0].makingDiscountPercent || 0;
        } else if (hasDiamonds && activeSchemes.some(s => s.schemeType === 'DIAMOND' && s.diamondMakingDiscountPercent > 0)) {
            schemeMakingDiscountPercent = activeSchemes.find(s => s.schemeType === 'DIAMOND')?.diamondMakingDiscountPercent || 0;
        }

        let schemeMakingDiscountAmount = new Decimal(0);
        if (schemeMakingDiscountPercent > 0) {
            schemeMakingDiscountAmount = makingValue.times(schemeMakingDiscountPercent).dividedBy(100);
        }

        const manualDiscount = toDecimal(item.discount || 0);
        const totalDiscountAmount = manualDiscount.plus(schemeMakingDiscountAmount);
        let discountedMakingValue = makingValue;
        if (totalDiscountAmount.gt(0)) {
            discountedMakingValue = decimalMax(0, makingValue.minus(totalDiscountAmount));
        }

        // 7. Subtotal (fallback to fixed product price/finalPrice when no metal/making/stone breakdown exists)
        const baseFallbackPrice = toDecimal(productData.price || productData.finalPrice || 0).times(unitQty);
        const subtotal = Number(metalValue) === 0 && Number(discountedMakingValue) === 0 && Number(lineStoneValue) === 0 && baseFallbackPrice.gt(0)
            ? decimalMax(0, baseFallbackPrice.minus(manualDiscount))
            : metalValue.plus(discountedMakingValue).plus(lineStoneValue);

        // 8. GST (dynamic product gstRate, default 3%)
        const gstRate = toDecimal(productData.gstRate || 3);
        const gst = subtotal.times(gstRate).dividedBy(100);

        // 9. Totals
        const finalTotal = subtotal.plus(gst);

        const itemGross = metalValue.plus(makingValue).plus(lineStoneValue);
        cartGrossSubtotal = cartGrossSubtotal.plus(itemGross);
        cartSubtotal = cartSubtotal.plus(subtotal);
        cartGst = cartGst.plus(gst);
        cartTotal = cartTotal.plus(finalTotal);

        calculatedItems.push({
            originalIndex: pItem.originalIndex,
            ...productData,
            calculatedPrice: {
                metalValue: Number(metalValue.toFixed(2)),
                makingCharge: Number(makingValue.toFixed(2)),
                originalMakingCharge: Number(makingValue.toFixed(2)),
                unitMakingCharge: makingCharges,
                weightForMakingBasis,
                weightForMaking: roundTo3(weightForMaking),
                eligibleGoldWeight: Number(eligibleGoldWeight.toFixed(3)),
                discountedMakingValue: Number(discountedMakingValue.toFixed(2)),
                stoneValue: lineStoneValue,
                discountAmount: Number(totalDiscountAmount.toFixed(2)),
                subtotal: Number(subtotal.toFixed(2)),
                gst: Number(gst.toFixed(2)),
                finalTotal: Number(finalTotal.toFixed(2)),
                rateUsed,
                currentPurityRate: Number(currentPurityRate.toFixed(2)),
                rateLock: {
                    referencePurity: itemConsumedBreakdown[0]?.referencePurity || activeMemos[0]?.referencePurity || '22K',
                    productPurity: productPurity,
                    appliedProductGrams: Number(appliedProductGrams.toFixed(6)),
                    remainingProductGrams: Number(remainingProductGrams.toFixed(6)),
                    consumedRefGrams: roundTo4(itemConsumedBreakdown.reduce((s, b) => s + b.consumedRefGrams, 0)),
                    lockedPortionValue: Number(lockedPortionValue.toFixed(2)),
                    remainingPortionValue: Number(remainingPortionValue.toFixed(2)),
                    savings: Number(itemSavings.toFixed(2)),
                    lockedRate: itemConsumedBreakdown[0]?.lockedRate || activeMemos[0]?.lockedRate.toNumber() || 0,
                    effectiveLockedRate: itemConsumedBreakdown[0]?.effectiveKaratRate || (itemConsumedBreakdown[0]?.lockedRate ? Number((itemConsumedBreakdown[0].lockedRate * (prodKarat.toNumber() / parseKarat(itemConsumedBreakdown[0].referencePurity))).toFixed(2)) : 0),
                    breakdown: itemConsumedBreakdown
                },
                schemeLock: schemeItemBreakdown.length > 0 ? {
                    schemeId: schemeItemBreakdown[0].schemeId,
                    schemeType: 'GOLD',
                    purity: schemeItemBreakdown[0].purity,
                    initialGoldWeight: Number(totalItemGoldWeight.toFixed(6)),
                    savedGoldDeducted: Number(schemeGoldDeductedGrams.toFixed(6)),
                    restGoldWeight: Number(remainingProductGrams.toFixed(6)),
                    todayRate: Number(currentPurityRate.toFixed(2)),
                    restGoldValue: Number(remainingPortionValue.toFixed(2)),
                    makingDiscountPercent: schemeMakingDiscountPercent,
                    savings: Number(schemeGoldDeductedGrams.times(currentPurityRate).toFixed(2))
                } : null
            },
            quantity: qty
        });
    }

    calculatedItems.sort((a, b) => a.originalIndex - b.originalIndex);
    calculatedItems.forEach(i => { delete i.originalIndex; });

    let totalAdvanceDeduction = new Decimal(0);
    for (const m of activeMemos) {
        let cashDeducted = new Decimal(0);
        if (m.initialGrams && m.initialGrams.gt(0)) {
            const fractionConsumed = decimalMin(1, m.consumedGrams.dividedBy(m.initialGrams));
            cashDeducted = decimalMin(m.balance, fractionConsumed.times(m.originalAmount || m.balance));
        } else {
            cashDeducted = decimalMin(m.balance, m.consumedValue);
        }
        m.cashAdvanceDeducted = cashDeducted;
        totalAdvanceDeduction = totalAdvanceDeduction.plus(cashDeducted);
    }

    return {
        items: calculatedItems,
        summary: {
            grossSubtotal: roundTo2(cartGrossSubtotal.toNumber()),
            subtotal: roundTo2(cartSubtotal.toNumber()),
            gst: roundTo2(cartGst.toNumber()),
            total: roundTo2(cartSubtotal.plus(cartGst).toNumber()),
            goldLock: activeMemos.length > 0 && activeMemos.some(m => m.consumedGrams.gt(0) || m.initialGrams.gt(0)) ? {
                memoId: activeMemos.map(m => m.memoId).join(', '),
                referencePurity: activeMemos[0]?.referencePurity || '22K',
                lockedRate: activeMemos[0]?.lockedRate.toNumber() || 0,
                initialAvailableGrams: roundTo4(activeMemos.reduce((s, m) => s.plus(m.initialGrams), new Decimal(0)).toNumber()),
                consumedRefGrams: roundTo4(activeMemos.reduce((s, m) => s.plus(m.consumedGrams), new Decimal(0)).toNumber()),
                remainingRefGrams: roundTo4(activeMemos.reduce((s, m) => s.plus(m.availableGrams), new Decimal(0)).toNumber()),
                totalLockedGoldValue: roundTo2(totalLockedGoldValue.toNumber()),
                totalCustomerSavings: roundTo2(totalCustomerSavings.toNumber()),
                totalAdvanceDeduction: roundTo2(totalAdvanceDeduction.toNumber()),
                memos: activeMemos.map(m => ({
                    memoId: m.memoId,
                    referencePurity: m.referencePurity,
                    lockedRate: Number(m.lockedRate.toFixed(2)),
                    initialAvailableGrams: Number(m.initialGrams.toFixed(4)),
                    consumedRefGrams: Number(m.consumedGrams.toFixed(4)),
                    remainingRefGrams: Number(m.availableGrams.toFixed(4)),
                    consumedValue: Number((m.cashAdvanceDeducted || m.consumedValue).toFixed(2)),
                    lockedGoldDeliveredValue: Number(m.consumedValue.toFixed(2)),
                    remainingBalance: Number(decimalMax(0, m.balance.minus(m.cashAdvanceDeducted || m.consumedValue)).toFixed(2))
                }))
            } : null,
            scheme: activeSchemes.length > 0 && activeSchemes.some(s => s.consumedGrams.gt(0) || s.consumedValue.gt(0)) ? {
                schemes: activeSchemes.map(s => ({
                    schemeId: s.schemeId,
                    schemeType: s.schemeType,
                    purity: s.purity,
                    initialGrams: Number(s.initialGrams.toFixed(4)),
                    consumedRefGrams: Number(s.consumedGrams.toFixed(4)),
                    remainingRefGrams: Number(s.availableGrams.toFixed(4)),
                    consumedValue: Number(s.consumedValue.toFixed(2)),
                    makingDiscountPercent: s.makingDiscountPercent,
                    diamondDiscountPercent: s.diamondDiscountPercent
                })),
                consumedRefGrams: roundTo4(activeSchemes.reduce((s, sch) => s.plus(sch.consumedGrams), new Decimal(0)).toNumber()),
                remainingRefGrams: roundTo4(activeSchemes.reduce((s, sch) => s.plus(sch.availableGrams), new Decimal(0)).toNumber()),
                totalCustomerSavings: roundTo2(activeSchemes.reduce((s, sch) => s.plus(sch.consumedValue), new Decimal(0)).toNumber())
            } : null
        }
    };
};


/**
 * Create a new POS sale with ERP Financial Integration
 */
const createOrder = async (orderData) => {
    const preTenantId = orderData.tenantId;
    if (preTenantId) await assertPeriodUnlocked(preTenantId, new Date());
    return await prisma.$transaction(async (tx) => {
        const tenantId = orderData.tenantId;
        if (!tenantId) throw new ApiError(403, 'Tenant context is required for POS billing');

        // 0. Offline / Retry Idempotency Guard
        if (orderData.clientRequestId) {
            const existingOrder = await tx.pOSOrder.findFirst({
                where: { tenantId, clientRequestId: String(orderData.clientRequestId) },
                include: {
                    staff: { select: { name: true } },
                    customer: { select: { id: true, name: true, phone: true, email: true, addresses: true } },
                    items: { include: { product: { include: { metalDetails: true, stoneDetails: true, images: true } } } }
                }
            });
            if (existingOrder) {
                return { ...existingOrder, duplicateReplay: true };
            }
        }

        // Resolve branch strictly within tenantId
        const store = await tx.store.findFirst({
            where: {
                tenantId,
                ...(orderData.storeId ? { id: orderData.storeId } : { shop_id: orderData.shop_id })
            },
            include: { invoiceSettings: true }
        });
        if (!store) throw new ApiError(403, `Branch not found or unauthorized for your shop: ${orderData.shop_id || orderData.storeId}`);
        const storeId = store.id;

        // Validate PAN for large transactions before generating sequential invoice number
        if (orderData.grandTotal > 200000 && !orderData.customerPan) {
            throw new Error('PAN is mandatory for transactions above ₹2,00,000');
        }
        if (orderData.customerPan && !/^[A-Z]{5}[0-9]{4}[A-Z]{1}$/.test(orderData.customerPan)) {
            throw new Error('Invalid PAN card format. It should be like ABCDE1234F');
        }

        // Capture immutable business & branch identity snapshot at billing time
        const businessSnapshot = await buildBusinessSnapshot({ tx, tenantId, storeId });

        // 1. Generate per-tenant/per-branch sequential Invoice Number
        const orderNumber = await nextBranchDocumentNumber({
            tx,
            tenantId,
            storeId,
            docType: 'INVOICE',
            prefix: businessSnapshot?.invoicePrefix || store.shop_id || 'INV'
        });

        // Prepare totals
        let totalCash = 0;
        let totalCard = 0;
        let totalUpi = 0;
        let totalBank = 0;
        let totalOnline = 0;
        let totalCredit = 0;
        let totalSchemeRedemption = 0;
        let totalCreditMemo = 0;
        let totalGiftVoucher = 0;
        let totalLayawayAdvance = 0;
        let totalLoyaltyDiscount = 0;
        let loyaltyPointsRedeemed = 0;

        for (const payment of orderData.payments || []) {
            const amt = Number(payment.amount) || 0;
            if (payment.method === 'cash') {
                totalCash += amt;
            } else if (payment.method === 'card') {
                totalCard += amt;
                totalOnline += amt;
            } else if (payment.method === 'upi') {
                totalUpi += amt;
                totalOnline += amt;
            } else if (['neft', 'rtgs', 'neft_rtgs', 'bank_transfer'].includes(payment.method)) {
                totalBank += amt;
                totalOnline += amt;
                const specificMethod = payment.method === 'rtgs' ? 'rtgs' : 'neft';
                const rawUtr = payment.utrNumber || payment.referenceId || payment.transactionId;
                const cleanUtr = await validateAndCheckDuplicateUtr(tx, rawUtr, payment.method.toUpperCase(), tenantId);
                payment.utrNumber = cleanUtr;
                payment.referenceId = cleanUtr;
                orderData.notes = (orderData.notes ? orderData.notes + '||' : '') + `PAYMENT_REF:${specificMethod}:UTR:${cleanUtr}:${amt}`;
            } else if (payment.method === 'cheque') {
                totalBank += amt;
                totalOnline += amt;
                const chqRef = String(payment.utrNumber || payment.referenceId || payment.chequeNumber || '').trim();
                if (chqRef) {
                    orderData.notes = (orderData.notes ? orderData.notes + '||' : '') + `PAYMENT_REF:cheque:CHQ:${chqRef}:${amt}`;
                }
            } else if (['online', 'netbanking', 'razorpay', 'wallet'].includes(payment.method)) {
                totalOnline += amt;
                if (payment.referenceId || payment.transactionId) {
                    const ref = String(payment.referenceId || payment.transactionId).trim();
                    orderData.notes = (orderData.notes ? orderData.notes + '||' : '') + `PAYMENT_REF:${payment.method}:REF:${ref}:${amt}`;
                }
            } else if (payment.method === 'credit') {
                totalCredit += amt;
            } else if (payment.method === 'scheme_redemption') {
                totalSchemeRedemption += amt;
            } else if (payment.method === 'credit_memo') {
                totalCreditMemo += amt;
            } else if (payment.method === 'gift_voucher') {
                const vCode = String(payment.referenceId || payment.voucherCode || '').trim().toUpperCase();
                if (!vCode) throw new ApiError(400, 'Gift voucher code is required for gift_voucher payment');
                const voucher = tx.giftVoucher
                    ? await tx.giftVoucher.findFirst({ where: { tenantId, code: vCode } })
                    : null;
                if (!voucher) throw new ApiError(404, `Gift Voucher "${vCode}" not found`);
                if (!['active', 'partially_redeemed'].includes(String(voucher.status || 'active').toLowerCase())) {
                    throw new ApiError(400, `Gift Voucher ${vCode} is ${voucher.status} and cannot be redeemed`);
                }
                if (voucher.expiryDate && new Date(voucher.expiryDate) < new Date()) {
                    throw new ApiError(400, `Gift Voucher ${vCode} is expired`);
                }
                if (Number(voucher.remainingBalance) < amt) {
                    throw new ApiError(400, `Insufficient Gift Voucher balance (₹${voucher.remainingBalance} available vs ₹${amt})`);
                }
                const nextBal = roundTo2(Number(voucher.remainingBalance) - amt);
                await tx.giftVoucher.update({
                    where: { id: voucher.id },
                    data: {
                        remainingBalance: nextBal,
                        status: nextBal <= 0 ? 'redeemed' : 'partially_redeemed'
                    }
                });
                totalGiftVoucher += amt;
                orderData.notes = (orderData.notes ? orderData.notes + '||' : '') + `PAYMENT_REF:gift_voucher:${vCode}:${amt}`;
            } else if (payment.method === 'layaway_advance') {
                totalLayawayAdvance += amt;
            } else if (payment.method === 'loyalty_points') {
                if (!orderData.customerId) throw new ApiError(400, 'Customer ID is required to redeem loyalty points');
                const pts = Number(payment.points || Math.ceil(amt / 10));
                if (pts > 0) {
                    const redeemedValue = await loyaltyService.redeemPoints(orderData.customerId, pts, tx);
                    loyaltyPointsRedeemed += pts;
                    totalLoyaltyDiscount += Number(amt > 0 ? amt : redeemedValue);
                }
            }
        }

        // Preserve manual round-off deduction in order notes for invoice reprint/download
        if (orderData.roundOff && Number(orderData.roundOff) !== 0) {
            orderData.notes = (orderData.notes ? orderData.notes + '||' : '') + `ROUND_OFF:${orderData.roundOff}`;
        }

        // 2. Handle Scheme Redemption (with SECURITY VALIDATION & 27 RULES)
        const redeemedSchemeIds = [];
        const schemePayments = (orderData.payments || []).filter(p => p.method === 'scheme_redemption');
        const hasSchemesToRedeem = schemePayments.length > 0 || totalSchemeRedemption > 0 || (orderData.redeemedSchemeIds && orderData.redeemedSchemeIds.length > 0) || orderData.redeemedSchemeId;

        if (hasSchemesToRedeem) {
            const totalOrderAmount = Number(orderData.grandTotal || 0);
            if (!orderData.customerId) throw new ApiError(400, 'Customer ID is required to redeem a scheme');

            // Find all scheme redemption payment entries or redeemed scheme IDs
            let schemeTasks = schemePayments;
            if (schemeTasks.length === 0) {
                const rawIds = orderData.redeemedSchemeIds || (orderData.redeemedSchemeId ? [orderData.redeemedSchemeId] : []);
                schemeTasks = (Array.isArray(rawIds) ? rawIds : [rawIds]).map(id => ({ schemeId: id, amount: 0 }));
            }

            if (schemeTasks.length === 0) {
                throw new ApiError(400, 'Scheme ID is required for scheme redemption');
            }

            // Calculate total cart weights and charges for scheme eligibility
            let totalNetGoldWeightRequired = 0;
            let eligibleMakingCharges = 0;
            let eligibleDiamondPrice = 0;
            let eligibleDiamondMaking = 0;

            for (const item of orderData.items || []) {
                const prodId = item.productId || item.product;
                const product = await tx.product.findFirst({
                    where: { id: prodId, tenantId },
                    include: { category: true, metalDetails: true }
                });
                if (product) {
                    const category = (product.category?.name || '').toLowerCase();
                    const title = (product.title || product.name || '').toLowerCase();

                    // Rule 7: Bullion restriction
                    if (category.includes('coin') || category.includes('bar') || title.includes('coin') || title.includes('gold bar')) {
                        throw new ApiError(400, `Bullion Restriction: Scheme is not applicable to coins or bars (${product.title || product.name}). Applicable to jewellery.`);
                    }

                    const itemNetWeight = Number(item.netWeight || product.metalDetails?.netWeight || product.netWeight || product.weight || 0) * (item.quantity || 1);
                    const itemGrossWeight = Number(item.grossWeight || product.metalDetails?.grossWeight || product.grossWeight || product.weight || itemNetWeight) * (item.quantity || 1);
                    totalNetGoldWeightRequired += itemNetWeight;

                    let itemMaking = Number(item.makingCharge || 0) * (item.quantity || 1);
                    if (!itemMaking) {
                        const unitMaking = Number(product.makingCharges || 0);
                        if (product.makingChargeType === 'per_gram') {
                            const w = hasSchemesToRedeem ? (itemGrossWeight > 0 ? itemGrossWeight : itemNetWeight) : itemNetWeight;
                            itemMaking = unitMaking * w;
                        } else {
                            itemMaking = unitMaking * (item.quantity || 1);
                        }
                    }
                    eligibleMakingCharges += itemMaking;

                    const itemDiamondVal = Number(item.stoneCharges || product.stoneCharges || 0) * (item.quantity || 1);
                    eligibleDiamondPrice += itemDiamondVal;
                    eligibleDiamondMaking += itemMaking;
                }
            }

            let remainingGoldWeightToCover = totalNetGoldWeightRequired;

            for (const sp of schemeTasks) {
                const targetSchemeId = sp.schemeId || sp.referenceId || orderData.redeemedSchemeId;
                if (!targetSchemeId) throw new ApiError(400, 'Scheme ID is required for each scheme redemption');

                const scheme = await tx.scheme.findFirst({
                    where: { id: targetSchemeId, tenantId },
                    include: { customer: true, installments: true }
                });
                if (!scheme) throw new ApiError(404, `Scheme #${targetSchemeId} not found`);

                // Rule 10: Only the person in whose name the scheme is registered can redeem it
                if (scheme.customerId !== orderData.customerId) {
                    throw new ApiError(403, 'SECURITY ALERT: Unauthorized scheme redemption attempt. Scheme does not belong to this customer (Rule 10).');
                }

                if (scheme.status === 'closed') throw new ApiError(400, `Scheme #${scheme.schemeId || scheme.id} is already closed`);
                if (scheme.status === 'redeemed' && Number(scheme.accumulatedGrams || 0) <= Number(scheme.redeemedGrams || 0)) {
                    throw new ApiError(400, `Scheme #${scheme.schemeId || scheme.id} has already been fully redeemed`);
                }

                // Rule 5, 13 & 22: Tiered Benefit Ratio (4 Tiers)
                const monthlyInst = Number(scheme.monthlyInstallment || 1);
                const totalPaid = Number(scheme.totalPaid || 0);
                const totalMonths = Number(scheme.totalMonths || 11);
                const paidInstallmentCount = Math.min(totalMonths, Math.floor(totalPaid / (monthlyInst > 0 ? monthlyInst : 1)));

                const enrollmentDate = new Date(scheme.startDate || scheme.createdAt);
                const daysSinceEnrollment = Math.floor((new Date() - enrollmentDate) / (1000 * 60 * 60 * 24));

                let benefitRatio = 0;
                let benefitTier = 'NO_BENEFIT';
                const isFullTenure = scheme.status === 'matured' || scheme.status === 'completed' || (paidInstallmentCount >= totalMonths) || (daysSinceEnrollment >= 330 && daysSinceEnrollment <= 365);
                const isHalfTenure = !isFullTenure && ((paidInstallmentCount >= Math.ceil(totalMonths / 2)) || (daysSinceEnrollment >= 180 && daysSinceEnrollment < 330));

                if (isFullTenure) {
                    benefitRatio = 1.0;
                    benefitTier = 'FULL_TENURE_100_PERCENT_BENEFIT';
                } else if (!isFullTenure && daysSinceEnrollment >= 365) {
                    benefitRatio = 0;
                    benefitTier = 'EXPIRED_365_DAYS_ZERO_BENEFIT';
                } else if (isHalfTenure) {
                    benefitRatio = 0.5;
                    benefitTier = 'TENURE_6_TO_11_MONTHS_PARTIAL_BENEFIT';
                } else {
                    benefitRatio = 0;
                    benefitTier = 'TENURE_UNDER_6_MONTHS_ZERO_BENEFIT';
                }

                // Rule 9: PAN card mandatory for purchases exceeding ₹2,00,000
                const customerPan = scheme.customer?.panNumber || orderData.customerPan;
                if (totalOrderAmount > 200000 && !customerPan) {
                    throw new ApiError(400, 'Rule 9 Mandatory Requirement: PAN card is required for jewellery purchases exceeding ₹2,00,000.');
                }

                // Rule 18 & 19: No additional promotional coupons or vouchers can be combined with scheme benefit
                if (orderData.couponCode || orderData.voucherCode) {
                    throw new ApiError(400, 'Rule 18 & 19 Restriction: Additional promotional coupons or vouchers cannot be combined with scheme benefit redemption.');
                }
                if (orderData.discount && Number(orderData.discount) > 0 && !orderData.isSchemeDiscount) {
                    throw new ApiError(400, 'Rule 18 & 19 Restriction: Additional manual discounts cannot be combined with scheme benefit redemption.');
                }

                // Rule 26 & Dynamic Tenant Management Authorization: Dual OTP Verification
                const schemeOtp = sp.otp || orderData.schemeOtp;
                const managementOtp = sp.managementOtp || orderData.managementOtp;

                // Resolve authorized management approvers strictly within this tenant/branch
                const approverMemberships = await tx.tenantMembership.findMany({
                    where: {
                        tenantId,
                        isActive: true,
                        terminatedAt: null,
                        OR: [
                            { canApproveManagementOtp: true },
                            { roleCode: { in: ['business_owner', 'tenant_admin', 'admin', 'branch_manager', 'store_manager'] } }
                        ]
                    },
                    include: { user: { select: { id: true, name: true, phone: true } } }
                });
                const approverPhones = approverMemberships
                    .filter(m => m.canAccessAllBranches || m.primaryBranchId === storeId || (m.authorizedBranchIds || []).includes(storeId))
                    .map(m => m.user?.phone)
                    .filter(Boolean);

                const { cacheHelper } = require('../../config');
                let customerPreVerified = false;
                let mgmtPreVerified = false;
                if (cacheHelper) {
                    customerPreVerified = await cacheHelper.get(`scheme_customer_verified_${scheme.id}`);
                    mgmtPreVerified = await cacheHelper.get(`scheme_mgmt_verified_${scheme.id}`);
                }

                // Step 1: Mandatory Customer OTP Verification
                if (!schemeOtp && !customerPreVerified && !orderData.overrideSchemeOtp) {
                    throw new ApiError(400, `Rule 26 Mandatory Requirement: Customer OTP verification is required to authorize redemption of scheme #${scheme.schemeId || scheme.id}.`);
                }
                if (schemeOtp && !customerPreVerified && !orderData.overrideSchemeOtp) {
                    const otpService = require('../../utils/otpService');
                    await otpService.verifyOTP(scheme.customer.phone, schemeOtp, true);
                }

                // Step 2: Mandatory Tenant Management OTP Verification
                if (!managementOtp && !mgmtPreVerified && !orderData.overrideSchemeOtp) {
                    throw new ApiError(400, `Management Security Alert: Authorized management OTP verification is mandatory for scheme #${scheme.schemeId || scheme.id}.`);
                }
                if (managementOtp && !mgmtPreVerified && !orderData.overrideSchemeOtp) {
                    const otpService = require('../../utils/otpService');
                    let isMgmtValid = false;
                    try {
                        await otpService.verifyOTP(`scheme_mgmt_otp_${scheme.id}`, String(managementOtp).trim(), true);
                        isMgmtValid = true;
                    } catch (e) {
                        for (const phone of approverPhones) {
                            try {
                                await otpService.verifyOTP(phone, String(managementOtp).trim(), true);
                                isMgmtValid = true;
                                break;
                            } catch (e2) { }
                        }
                    }
                    if (!isMgmtValid && !mgmtPreVerified) {
                        throw new Error(`Invalid or expired Management OTP on scheme #${scheme.schemeId || scheme.id}.`);
                    }
                }

                // Clear scheme verification flags after successful billing usage
                if (cacheHelper) {
                    await cacheHelper.del(`scheme_customer_verified_${scheme.id}`).catch(() => { });
                    await cacheHelper.del(`scheme_mgmt_verified_${scheme.id}`).catch(() => { });
                }

                let metaDiscounts = {};
                try {
                    if (scheme.notes && scheme.notes.trim().startsWith('{')) {
                        metaDiscounts = JSON.parse(scheme.notes);
                    }
                } catch (e) { }

                const thisSchemeAppliedAmount = Number(sp.amount || 0);
                let newRedeemedGrams = Number(scheme.redeemedGrams || 0);
                let leftoverGrams = 0;
                let gramsDebited = 0;
                let missingGrams = 0;
                let newStatus = 'redeemed';
                let schemeRedemptionAudit = null;
                let schemeGoldRateUsed = null;

                if (scheme.schemeType === 'GOLD') {
                    const totalAccumulated = Number(scheme.accumulatedGrams || 0);
                    const currentRedeemed = Number(scheme.redeemedGrams || 0);
                    const availableGrams = Number(Math.max(0, totalAccumulated - currentRedeemed).toFixed(4));

                    if (availableGrams <= 0) {
                        throw new ApiError(400, `Scheme #${scheme.schemeId || scheme.id} has zero remaining gold grams available for redemption.`);
                    }

                    const weightToDebitAgainst = remainingGoldWeightToCover > 0 ? remainingGoldWeightToCover : availableGrams;
                    gramsDebited = Number(Math.min(availableGrams, weightToDebitAgainst).toFixed(4));
                    leftoverGrams = Number(Math.max(0, availableGrams - gramsDebited).toFixed(4));
                    missingGrams = Number(Math.max(0, weightToDebitAgainst - availableGrams).toFixed(4));
                    newRedeemedGrams = Number((currentRedeemed + gramsDebited).toFixed(4));
                    newStatus = leftoverGrams > 0.0001 ? 'partially_redeemed' : 'redeemed';
                    remainingGoldWeightToCover = Math.max(0, remainingGoldWeightToCover - gramsDebited);

                    const p = String(scheme.purity || '22K').trim().toUpperCase();
                    const aliases = (p === '22K' || p === '916' || p === '22KT') ? ['22K', '916', '22KT'] :
                        (p === '18K' || p === '750' || p === '18KT') ? ['18K', '750', '18KT'] :
                            (p === '14K' || p === '585' || p === '14KT') ? ['14K', '585', '14KT'] :
                                (p === '24K' || p === '999' || p === '24KT') ? ['24K', '999', '24KT'] : [p];

                    const schemeRateRecord = await tx.schemeGoldRate.findFirst({
                        where: {
                            tenantId,
                            metal: { equals: 'gold', mode: 'insensitive' },
                            purity: { in: aliases, mode: 'insensitive' }
                        },
                        orderBy: [{ effectiveDate: 'desc' }, { createdAt: 'desc' }]
                    });
                    if (schemeRateRecord) {
                        schemeGoldRateUsed = Number(Number(schemeRateRecord.ratePerGram).toFixed(2));
                    }

                    const configuredGoldFull = Number(metaDiscounts.goldMakingDiscountFull || metaDiscounts.goldMakingDiscountUpToFull || 100);
                    const configuredGoldHalf = Number(metaDiscounts.goldMakingDiscountUpToHalf || 50);
                    const makingDiscountPercent = benefitRatio === 1.0 ? configuredGoldFull : (benefitRatio === 0.5 ? configuredGoldHalf : 0);
                    const makingDiscountAmount = roundTo2(eligibleMakingCharges * (makingDiscountPercent / 100));

                    schemeRedemptionAudit = {
                        schemeType: 'GOLD',
                        purity: scheme.purity,
                        availableGramsBefore: availableGrams,
                        gramsDebited,
                        leftoverGrams,
                        missingGrams,
                        totalNetGoldWeightRequired: Number(totalNetGoldWeightRequired.toFixed(4)),
                        schemeGoldRateUsed,
                        missingGoldPricedAtSchemeRate: (missingGrams > 0 && schemeGoldRateUsed) ? roundTo2(missingGrams * schemeGoldRateUsed) : 0,
                        eligibleMakingCharges,
                        makingDiscountPercent,
                        makingDiscountAmount,
                        benefitTier,
                        benefitRatio
                    };
                } else if (scheme.schemeType === 'DIAMOND') {
                    const configuredDiaFull = Number(metaDiscounts.diamondFlatDiscountFull || 40);
                    const configuredDiaHalf = Number(metaDiscounts.diamondFlatDiscountHalf || 20);
                    const configuredDiaMakingFull = Number(metaDiscounts.diamondMakingDiscountFull || metaDiscounts.diamondMakingFlatDiscountFull || 40);
                    const configuredDiaMakingHalf = Number(metaDiscounts.diamondMakingDiscountHalf || metaDiscounts.diamondMakingFlatDiscountHalf || 20);

                    const diamondDiscountPercent = benefitRatio === 1.0 ? configuredDiaFull : (benefitRatio === 0.5 ? configuredDiaHalf : 0);
                    const makingDiscountPercent = benefitRatio === 1.0 ? configuredDiaMakingFull : (benefitRatio === 0.5 ? configuredDiaMakingHalf : 0);
                    const diamondDiscountAmount = roundTo2(eligibleDiamondPrice * (diamondDiscountPercent / 100));
                    const makingDiscountAmount = roundTo2(eligibleDiamondMaking * (makingDiscountPercent / 100));

                    schemeRedemptionAudit = {
                        schemeType: 'DIAMOND',
                        eligibleDiamondPrice,
                        diamondDiscountPercent,
                        diamondDiscountAmount,
                        eligibleDiamondMaking,
                        makingDiscountPercent,
                        makingDiscountAmount,
                        benefitTier,
                        benefitRatio
                    };
                }

                // Update scheme status and grams balance
                const recordedRedemptionAmount = thisSchemeAppliedAmount > 0
                    ? thisSchemeAppliedAmount
                    : (scheme.schemeType === 'GOLD' ? roundTo2(gramsDebited * (schemeGoldRateUsed || 0)) : Number(scheme.totalPaid || 0));

                await tx.scheme.update({
                    where: { id: scheme.id },
                    data: {
                        redeemedGrams: newRedeemedGrams,
                        status: newStatus,
                        redemptionDate: new Date(),
                        redemptionValue: (Number(scheme.redemptionValue || 0) + recordedRedemptionAmount)
                    }
                });

                // Activity Log for Scheme Redemption
                await tx.schemeActivityLog.create({
                    data: {
                        schemeId: scheme.id,
                        action: 'REDEMPTION',
                        description: `Scheme redeemed on order ${orderNumber}. Applied: ₹${recordedRedemptionAmount.toLocaleString('en-IN')}.${scheme.schemeType === 'GOLD' ? ` Debited: ${gramsDebited}g, Leftover: ${leftoverGrams}g.` : ''}`,
                        details: {
                            orderNumber,
                            totalOrderAmount,
                            thisSchemeAppliedAmount,
                            daysSinceEnrollment,
                            customerPhone: scheme.customer?.phone,
                            managementAuthorized: true,
                            customerPan: customerPan ? `****${customerPan.slice(-4)}` : null,
                            ...schemeRedemptionAudit
                        },
                        performedById: orderData.billedBy
                    }
                });

                redeemedSchemeIds.push(scheme.id);
                // Append Scheme tag to order notes so printable invoice and reprints can parse it
                orderData.notes = (orderData.notes ? orderData.notes + '||' : '') + `PAYMENT_REF:scheme:${scheme.schemeId || scheme.id}:${thisSchemeAppliedAmount}:GRAMS:${gramsDebited}:TYPE:${scheme.schemeType}:DISC:${schemeRedemptionAudit?.makingDiscountPercent || 0}`;
            }
        }

        // 3. Handle Credit Memo Redemption
        if (totalCreditMemo > 0) {
            const verifiedCustomerPhonesInBatch = new Set();
            for (const payment of orderData.payments) {
                if (payment.method === 'credit_memo') {
                    if (!payment.referenceId || !payment.referenceId.trim()) {
                        throw new ApiError(400, 'Reference ID (Credit Memo ID) is required for credit_memo payment. Please select a valid Credit Memo.');
                    }

                    const parsedAmount = Number(payment.amount);
                    const memo = await tx.creditMemo.findFirst({
                        where: {
                            tenantId,
                            memoId: payment.referenceId.trim()
                        },
                        include: { customer: { select: { phone: true } } }
                    });

                    if (!memo) throw new ApiError(404, `Credit Memo #${payment.referenceId} not found.`);
                    if (Number(memo.balance) < parsedAmount) {
                        throw new ApiError(400, `Credit Memo #${payment.referenceId} has insufficient balance. (Available: ₹${memo.balance}, Required: ₹${parsedAmount})`);
                    }

                    // Security: Verify OTP or redemption authorization token
                    const authToken = payment.redemptionAuthToken || orderData.creditMemoAuthToken;
                    const otp = payment.otp || payment.redemptionOtp || orderData.creditMemoOtp;
                    let authValid = false;

                    if (authToken) {
                        const { cacheHelper } = require('../../config');
                        if (cacheHelper) {
                            const cachedAuth = await cacheHelper.get(`credit_memo_auth_${authToken}`);
                            if (
                                cachedAuth &&
                                !cachedAuth.used &&
                                (!cachedAuth.tenantId || cachedAuth.tenantId === tenantId) &&
                                cachedAuth.memoIds?.includes(memo.memoId)
                            ) {
                                authValid = true;
                            }
                        }
                    }

                    if (!authValid) {
                        if (!otp) {
                            throw new ApiError(400, `Security Requirement: Customer OTP verification is required to redeem Credit Memo #${memo.memoId}.`);
                        }
                        const cleanCustomerPhone = memo.customer?.phone ? String(memo.customer.phone).replace(/\D/g, '').slice(-10) : null;
                        let otpVerified = false;

                        // If this customer's OTP was already verified in this batch, approve seamlessly
                        if (cleanCustomerPhone && verifiedCustomerPhonesInBatch.has(cleanCustomerPhone)) {
                            otpVerified = true;
                        } else {
                            const otpService = require('../../utils/otpService');
                            const otpKey = `credit_memo_otp_${tenantId}:${memo.memoId}`;
                            try {
                                await otpService.verifyOTP(otpKey, String(otp).trim(), false);
                                otpVerified = true;
                            } catch (e1) {
                                if (cleanCustomerPhone) {
                                    try {
                                        await otpService.verifyOTP(cleanCustomerPhone, String(otp).trim(), false);
                                        otpVerified = true;
                                    } catch (e2) { }
                                }
                            }
                        }

                        if (otpVerified && cleanCustomerPhone) {
                            verifiedCustomerPhonesInBatch.add(cleanCustomerPhone);
                        } else if (!otpVerified) {
                            throw new ApiError(400, `Invalid or expired OTP for Credit Memo #${memo.memoId}. Redemption denied for security.`);
                        }
                    }

                    const currentBal = toDecimal(memo.balance);
                    const parsedAmt = toDecimal(parsedAmount);
                    const newBalDecimal = decimalMax(0, currentBal.minus(parsedAmt));
                    const newBalance = Number(newBalDecimal.toFixed(2));
                    let newRemainingGrams = memo.remainingGrams !== null ? toDecimal(memo.remainingGrams) : null;
                    let newRemainingPureGrams = memo.remainingPureGrams !== null ? toDecimal(memo.remainingPureGrams) : null;

                    let gramsConsumed = new Decimal(0);
                    const refPurity = memo.referencePurity || memo.exchangePurity || '22K';
                    const rate = toDecimal(memo.lockedGoldRate || 0);

                    if (newBalance <= 0) {
                        gramsConsumed = toDecimal(memo.remainingGrams || 0);
                        newRemainingGrams = new Decimal(0);
                        newRemainingPureGrams = new Decimal(0);
                    } else if (rate.gt(0)) {
                        // Check if exact consumed reference grams is supplied from backend calculated cart
                        if (payment.consumedRefGrams && Number(payment.consumedRefGrams) > 0) {
                            gramsConsumed = toDecimal(payment.consumedRefGrams);
                        } else {
                            gramsConsumed = parsedAmt.dividedBy(rate);
                        }

                        if (newRemainingGrams !== null) {
                            newRemainingGrams = decimalMax(0, newRemainingGrams.minus(gramsConsumed));
                        }
                        if (newRemainingPureGrams !== null) {
                            const pureGramsConsumed = toDecimal(toPureGoldGrams(gramsConsumed.toNumber(), refPurity));
                            newRemainingPureGrams = decimalMax(0, newRemainingPureGrams.minus(pureGramsConsumed));
                        }
                    }

                    await tx.creditMemo.update({
                        where: { id: memo.id },
                        data: {
                            balance: newBalance,
                            remainingGrams: newRemainingGrams !== null ? Number(newRemainingGrams.toFixed(4)) : null,
                            remainingPureGrams: newRemainingPureGrams !== null ? Number(newRemainingPureGrams.toFixed(4)) : null,
                            status: (newBalance <= 0 || (newRemainingGrams !== null && newRemainingGrams.lte(0.0001))) ? 'applied' : 'active'
                        }
                    });

                    // Store reference for invoice re-printing with grams and locked rate details (deduplicating existing notes)
                    const memoTag = (rate.gt(0))
                        ? `PAYMENT_REF:credit_memo:${memo.memoId}:${parsedAmount}:GRAMS:${Number(gramsConsumed.toFixed(3))}:PURITY:${refPurity}:RATE:${rate.toNumber()}`
                        : `PAYMENT_REF:credit_memo:${memo.memoId}:${parsedAmount}`;

                    if (orderData.notes && typeof orderData.notes === 'string') {
                        const existingParts = orderData.notes.split('||').filter(p => !p.startsWith(`PAYMENT_REF:credit_memo:${memo.memoId}:`) && p !== `PAYMENT_REF:credit_memo:${memo.memoId}`);
                        orderData.notes = existingParts.length > 0 ? existingParts.join('||') + '||' + memoTag : memoTag;
                    } else {
                        orderData.notes = memoTag;
                    }
                }
            }
        }

        // Determine Intra-state (CGST + SGST) vs Inter-state (IGST) based on Branch State Code & Place of Supply
        const branchStateCode = String(
            businessSnapshot?.stateCode || store.stateCode || (businessSnapshot?.gstin ? String(businessSnapshot.gstin).slice(0, 2) : '')
        ).trim();
        const posStateCode = String(
            orderData.placeOfSupplyStateCode ||
            (orderData.customerGst ? String(orderData.customerGst).slice(0, 2) : branchStateCode)
        ).trim();
        const rawItems = Array.isArray(orderData.items) ? orderData.items : [];
        let computedLineSubTotal = 0;
        let computedLineTax = 0;
        let hasLinePrices = false;
        for (const it of rawItems) {
            const qty = Number(it.quantity ?? 1);
            if (!Number.isFinite(qty) || qty <= 0) {
                throw new ApiError(400, 'Every POS item must have a positive quantity');
            }
            const unitPrice = Number(it.price ?? it.unitPrice ?? 0);
            const itemTax = Number(it.taxAmount ?? 0);
            if (unitPrice < 0 || itemTax < 0) {
                throw new ApiError(400, 'Item price and tax cannot be negative');
            }
            if (it.price !== undefined || it.unitPrice !== undefined) {
                hasLinePrices = true;
                // Support both per-unit price and line-total price conventions
                const lineVal = it.totalAmount !== undefined && Number(it.totalAmount) > 0
                    ? Math.max(0, Number(it.totalAmount) - itemTax)
                    : unitPrice * qty;
                computedLineSubTotal += lineVal;
                computedLineTax += itemTax;
            }
        }

        const resolvedSubTotal = Number(orderData.subTotal ?? orderData.subtotal ?? (hasLinePrices ? roundTo2(computedLineSubTotal) : 0));
        const resolvedTaxTotal = Number(orderData.totalGST ?? orderData.taxTotal ?? (hasLinePrices ? roundTo2(computedLineTax) : 0));
        const resolvedDiscount = Number(orderData.discount ?? orderData.discountTotal ?? 0);
        const resolvedRoundOff = Number(orderData.roundOff ?? 0);
        if (resolvedSubTotal < 0 || resolvedTaxTotal < 0 || resolvedDiscount < 0) {
            throw new ApiError(400, 'Subtotal, tax, and discount cannot be negative');
        }
        const isInterState = Boolean(branchStateCode && posStateCode && branchStateCode !== posStateCode);
        const igstTotal = isInterState ? roundTo2(resolvedTaxTotal) : 0;
        const cgstTotal = isInterState ? 0 : roundTo2(resolvedTaxTotal / 2);
        const sgstTotal = isInterState ? 0 : roundTo2(resolvedTaxTotal - cgstTotal);

        const expectedGrandTotal = roundTo2(resolvedSubTotal + resolvedTaxTotal - resolvedDiscount + resolvedRoundOff);
        const resolvedGrandTotal = Number(orderData.grandTotal ?? expectedGrandTotal);
        if (resolvedGrandTotal < 0) {
            throw new ApiError(400, 'Grand total cannot be negative');
        }
        if (hasLinePrices && rawItems.length > 0 && Math.abs(roundTo2(resolvedGrandTotal - expectedGrandTotal)) > 10) {
            throw new ApiError(400, `Invoice Grand Total (₹${resolvedGrandTotal}) does not match computed line items total (₹${expectedGrandTotal})`);
        }
        if (resolvedGrandTotal > 200000 && !orderData.customerPan) {
            throw new ApiError(400, 'PAN is mandatory for transactions above ₹2,00,000');
        }

        // Validate tender balance BEFORE persisting order, stock, or gift voucher mutations
        const preTenderTotal = roundTo2(
            totalCash + totalOnline + totalCredit + totalCreditMemo + totalSchemeRedemption + totalLayawayAdvance + totalGiftVoucher + totalLoyaltyDiscount
        );
        if (Math.abs(roundTo2(resolvedGrandTotal - preTenderTotal)) > 10) {
            throw new ApiError(400, `Payment tender total (₹${preTenderTotal}) does not match invoice Grand Total (₹${resolvedGrandTotal})`);
        }

        const order = await tx.pOSOrder.create({
            data: {
                tenantId,
                orderNumber,
                storeId: storeId,
                customerId: orderData.customerId || null,
                staffId: orderData.billedBy,
                customerPan: orderData.customerPan || null,
                customerGst: orderData.customerGst || null,
                clientRequestId: orderData.clientRequestId ? String(orderData.clientRequestId) : null,
                placeOfSupplyStateCode: posStateCode || null,
                businessSnapshot,
                subTotal: orderData.subTotal || orderData.subtotal || 0,
                taxTotal: resolvedTaxTotal,
                cgstTotal,
                sgstTotal,
                igstTotal,
                discountTotal: orderData.discount || orderData.discountTotal || 0,
                grandTotal: resolvedGrandTotal,
                cashPaid: totalCash,
                cardPaid: totalCard,
                upiPaid: totalUpi + totalBank + Math.max(0, totalOnline - totalCard - totalUpi - totalBank),
                creditUsed: totalCredit + totalCreditMemo + totalSchemeRedemption + totalGiftVoucher + totalLayawayAdvance,
                loyaltyPointsRedeemed,
                loyaltyDiscount: roundTo2(totalLoyaltyDiscount),
                status: 'completed',
                notes: orderData.notes,
                items: {
                    create: orderData.items.map(item => ({
                        productId: item.product || item.productId,
                        quantity: Number(item.quantity) || 1,
                        returnedQty: 0,
                        unitPrice: item.price || 0,
                        metalRate: item.goldRateAtTime || item.metalRate || orderData.metalRate || orderData.currentRate || 0,
                        discount: item.discount || 0,
                        taxAmount: item.taxAmount || 0,
                        totalPrice: item.totalAmount || 0,
                        itemSnapshot: {
                            basePrice: Number(item.price || 0),
                            makingCharges: Number(item.makingCharges || 0),
                            stoneValue: Number(item.stoneCharges || item.stoneValue || 0),
                            wastage: Number(item.wastage || 0),
                            discount: Number(item.discount || 0),
                            gstRate: Number(item.gstRate ?? 3),
                            taxAmount: Number(item.taxAmount || 0),
                            netWeight: Number(item.netWeight || 0),
                            grossWeight: Number(item.grossWeight || 0)
                        }
                    }))
                }
            },
            include: {
                staff: { select: { name: true } },
                customer: { select: { id: true, name: true, phone: true, email: true, addresses: true } },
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

        // Link Scheme Redemption to Order
        if (redeemedSchemeIds.length > 0) {
            for (const rSchemeId of redeemedSchemeIds) {
                await tx.scheme.update({
                    where: { id: rSchemeId },
                    data: { redemptionOrderId: order.id }
                });
            }
        }

        for (const item of order.items) {
            await inventoryService.updateStock(item.productId, -item.quantity, {
                type: 'sale',
                action: 'ITEM_SOLD',
                referenceId: order.id,
                referenceType: 'POSOrder',
                performedBy: orderData.billedBy,
                tenantId,
                storeId,
                notes: `Sold via POS Order #${order.orderNumber}`,
                tx
            });

            await tx.product.update({
                where: { id: item.productId },
                data: { status: 'sold' }
            });
        }

        // 6. Double-Entry Accounting Entries (Sales + Tax + Tender Debits)
        const acctEntries = [];
        if (totalCash > 0) acctEntries.push({ accountCode: '1001_CASH', accountName: 'Branch Cash in Hand', debit: totalCash, credit: 0 });
        if (totalOnline > 0) {
            acctEntries.push({ accountCode: '1002_BANK', accountName: 'Branch Bank / Card / UPI', debit: roundTo2(totalOnline), credit: 0 });
        }
        if (totalCredit > 0) acctEntries.push({ accountCode: '1200_AR', accountName: 'Accounts Receivable (Udhar)', debit: totalCredit, credit: 0 });
        if (totalCreditMemo + totalSchemeRedemption + totalLayawayAdvance > 0) {
            acctEntries.push({ accountCode: '2100_CUSTOMER_ADVANCE', accountName: 'Customer Advances / Schemes Applied', debit: roundTo2(totalCreditMemo + totalSchemeRedemption + totalLayawayAdvance), credit: 0 });
        }
        if (totalGiftVoucher > 0) {
            acctEntries.push({ accountCode: '2110_GIFT_VOUCHER_LIABILITY', accountName: 'Gift Voucher Liability Redeemed', debit: roundTo2(totalGiftVoucher), credit: 0 });
        }
        if (totalLoyaltyDiscount > 0) {
            acctEntries.push({ accountCode: '5010_LOYALTY_DISCOUNT', accountName: 'Customer Loyalty Redemption', debit: roundTo2(totalLoyaltyDiscount), credit: 0 });
        }
        const netSaleRevenue = Math.max(0, Number(order.grandTotal) - Number(order.taxTotal));
        if (netSaleRevenue > 0) acctEntries.push({ accountCode: '4001_SALES', accountName: 'jewellery Sales Revenue', debit: 0, credit: netSaleRevenue });
        if (Number(order.taxTotal) > 0) acctEntries.push({ accountCode: '2200_GST_OUTPUT', accountName: 'GST Output Payable', debit: 0, credit: Number(order.taxTotal) });

        // Ensure tender total reconciles with invoice grandTotal (allowing round-off <= Rs 10 via 5030_ROUNDOFF)
        const tenderTotal = roundTo2(
            totalCash + totalOnline + totalCredit + totalCreditMemo + totalSchemeRedemption + totalLayawayAdvance + totalGiftVoucher + totalLoyaltyDiscount
        );
        const tenderDiff = roundTo2(Number(order.grandTotal) - tenderTotal);
        if (Math.abs(tenderDiff) > 0.01 && Math.abs(tenderDiff) <= 10) {
            acctEntries.push({
                accountCode: '5030_ROUNDOFF',
                accountName: 'Invoice Round-Off Adjustment',
                debit: tenderDiff > 0 ? tenderDiff : 0,
                credit: tenderDiff < 0 ? Math.abs(tenderDiff) : 0
            });
        }

        const totalCostBasis = roundTo2(
            (order.items || []).reduce((sum, it) => {
                const unitCost = Number(it.product?.purchasePrice || 0);
                return sum + (unitCost > 0 ? unitCost * Number(it.quantity || 1) : 0);
            }, 0)
        );
        if (totalCostBasis > 0) {
            acctEntries.push({ accountCode: '5200_COGS', accountName: 'Cost of jewellery Sold', debit: totalCostBasis, credit: 0 });
            acctEntries.push({ accountCode: '1300_INVENTORY', accountName: 'jewellery Inventory', debit: 0, credit: totalCostBasis });
        }

        for (const entry of acctEntries) {
            await tx.accountingEntry.create({
                data: {
                    tenantId,
                    storeId,
                    voucherType: 'SALES',
                    voucherNumber: order.orderNumber,
                    accountCode: entry.accountCode,
                    accountName: entry.accountName,
                    debit: entry.debit,
                    credit: entry.credit,
                    referenceType: 'POSOrder',
                    referenceId: order.id,
                    narration: `POS Sale ${order.orderNumber}`,
                    createdById: orderData.billedBy
                }
            });
        }

        // 6. Update Daily Cashbook
        if (totalCash > 0 && cashbookService.updateCashbookOnEventPrisma) {
            await cashbookService.updateCashbookOnEventPrisma(storeId, totalCash, 'cash', 'sale', tx);
        }
        if (totalOnline > 0 && cashbookService.updateCashbookOnEventPrisma) {
            await cashbookService.updateCashbookOnEventPrisma(storeId, totalOnline, 'upi', 'sale', tx);
        }

        // 7. Handle Customer Credit (Udhar)
        if (totalCredit > 0) {
            if (!orderData.customerId) throw new Error('Customer ID is required for credit (Udhar) sales');

            if (cashbookService.updateCashbookOnEventPrisma) {
                await cashbookService.updateCashbookOnEventPrisma(storeId, totalCredit, 'credit', 'sale', tx);
            }

            if (ledgerService.recordTransactionPrisma) {
                await ledgerService.recordTransactionPrisma({
                    tenantId,
                    storeId,
                    customerId: orderData.customerId,
                    type: 'debit',
                    amount: totalCredit,
                    transactionType: 'sale',
                    referenceId: order.id,
                    referenceModel: 'POSOrder',
                    notes: `Credit sale from Order ${order.orderNumber}`,
                    performedBy: orderData.billedBy
                }, tx);
            }
        }

        // 7b. Handle Customer Credit Memo redemption in Ledger
        if (totalCreditMemo > 0 && orderData.customerId && ledgerService.recordTransactionPrisma) {
            await ledgerService.recordTransactionPrisma({
                tenantId,
                storeId,
                customerId: orderData.customerId,
                type: 'debit',
                amount: totalCreditMemo,
                transactionType: 'credit_memo_redemption',
                referenceId: order.id,
                referenceModel: 'POSOrder',
                paymentMethod: 'credit_memo',
                notes: `Advance adjusted via Credit Memo in Order ${order.orderNumber}`,
                performedBy: orderData.billedBy
            }, tx);
        }

        // 8. Award loyalty points & send Email
        let user = null;
        if (orderData.customerId) {
            user = await tx.user.findFirst({ where: { id: orderData.customerId, ...(tenantId ? { tenantId } : {}) } });
            if (user && loyaltyService.awardPointsPrisma) {
                await loyaltyService.awardPointsPrisma(user.id, orderData.grandTotal, tx, tenantId);
            }
        }

        order.payments = orderData.payments || [];
        order.customer = order.customer || user || orderData.customer || null;

        const recipientEmail = (user && user.email) || orderData.customerEmail || orderData.customer?.email;
        if (recipientEmail) {
            try {
                const recipientName = (user && user.name) || orderData.customerName || orderData.customer?.name || 'Valued Customer';
                const emailContent = generatePOSBillEmail(order, recipientName);
                await sendEmail({
                    to: recipientEmail,
                    emailType: 'customer',
                    subject: emailContent.subject,
                    text: emailContent.text,
                    html: emailContent.html
                });
            } catch (err) {
                console.error(`Failed to queue POS email for ${recipientEmail}: ${err.message}`);
            }
        }

        return order;
    }, { maxWait: 10000, timeout: 30000 });
};

const getStoreOrders = async (shop_id, query = {}, tenantId = null) => {
    const page = Math.max(1, parseInt(query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(query.limit, 10) || 20));
    const { search = '', orderId = '', startDate, endDate } = query;
    const skip = (page - 1) * limit;

    let storeId = shop_id;
    if (shop_id) {
        const isUUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(shop_id);
        if (!isUUID) {
            const store = await prisma.store.findFirst({
                where: { shop_id, ...(tenantId ? { tenantId } : {}) }
            });
            if (store) storeId = store.id;
        }
    }

    const where = {
        ...(tenantId ? { tenantId } : {}),
        ...(storeId ? { storeId } : {})
    };

    if (startDate && endDate) {
        let s = new Date(startDate);
        let e = new Date(endDate);
        if (isNaN(s.getTime())) s = new Date();
        if (isNaN(e.getTime())) e = new Date();
        if (s > e) { const tmp = s; s = e; e = tmp; }
        where.createdAt = { gte: s, lte: e };
    }

    if (orderId) {
        const cleanOrderId = String(orderId).trim();
        where.OR = [
            { id: cleanOrderId },
            { orderNumber: { equals: cleanOrderId, mode: 'insensitive' } },
            { orderNumber: { contains: cleanOrderId, mode: 'insensitive' } }
        ];
    } else if (search) {
        where.OR = [
            { orderNumber: { contains: search, mode: 'insensitive' } },
            { customer: { name: { contains: search, mode: 'insensitive' } } },
            { customer: { phone: { contains: search, mode: 'insensitive' } } }
        ];
    }

    const items = await prisma.pOSOrder.findMany({
        where,
        include: {
            staff: { select: { name: true } },
            customer: { select: { id: true, name: true, phone: true, email: true, addresses: true } },
            items: { include: { product: { include: { metalDetails: true, stoneDetails: true } } } }
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: Number(limit)
    });

    const total = await prisma.pOSOrder.count({ where });

    return {
        items,
        pagination: {
            totalItems: total,
            currentPage: Number(page),
            totalPages: Math.ceil(total / Number(limit))
        }
    };
};

const getOrderById = async (id, db = prisma, tenantId = null) => {
    return await db.pOSOrder.findFirst({
        where: { id, ...(tenantId ? { tenantId } : {}) },
        include: {
            store: { include: { invoiceSettings: true } },
            staff: { select: { name: true } },
            customer: { select: { id: true, name: true, phone: true, email: true, addresses: true } },
            items: { include: { product: { include: { metalDetails: true, stoneDetails: true } } } }
        }
    });
};

const getStoreAnalytics = async (shop_id, startDate, endDate, includeOnline = false, tenantId = null) => {
    let storeId = undefined;
    if (shop_id) {
        storeId = shop_id;
        const isUUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(shop_id);
        if (!isUUID) {
            const store = await prisma.store.findFirst({
                where: { shop_id, ...(tenantId ? { tenantId } : {}) }
            });
            if (store) storeId = store.id;
        }
    }

    let startDateTime = new Date(startDate);
    let endDateTime = new Date(endDate);
    if (isNaN(startDateTime.getTime())) startDateTime = new Date();
    if (isNaN(endDateTime.getTime())) endDateTime = new Date();
    if (startDateTime > endDateTime) {
        const temp = startDateTime;
        startDateTime = endDateTime;
        endDateTime = temp;
    }

    if (!tenantId) {
        throw ApiError.forbidden('Tenant context is required for store analytics');
    }
    const tenantScope = { tenantId };

    const stats = await prisma.pOSOrder.aggregate({
        where: {
            ...tenantScope,
            ...(storeId ? { storeId: storeId } : {}),
            createdAt: { gte: startDateTime, lte: endDateTime },
            status: 'completed'
        },
        _sum: {
            grandTotal: true,
            taxTotal: true
        },
        _count: {
            id: true
        }
    });

    const imitationStats = await prisma.imitationSale.aggregate({
        where: {
            ...tenantScope,
            ...(storeId ? { storeId: storeId } : {}),
            createdAt: { gte: startDateTime, lte: endDateTime },
            status: { not: 'cancelled' }
        },
        _sum: { grandTotal: true },
        _count: { id: true }
    });

    const creditMemoStats = await prisma.creditMemo.aggregate({
        where: {
            ...tenantScope,
            createdAt: { gte: startDateTime, lte: endDateTime },
            status: { not: 'cancelled' }
        },
        _sum: { originalAmount: true },
        _count: { id: true }
    });

    const posOrdersRaw = await prisma.pOSOrder.findMany({
        where: {
            ...tenantScope,
            ...(storeId ? { storeId: storeId } : {}),
            createdAt: { gte: startDateTime, lte: endDateTime },
            status: 'completed'
        },
        include: {
            items: {
                include: {
                    product: {
                        include: {
                            metalDetails: true,
                            stoneDetails: true
                        }
                    }
                }
            }
        },
        orderBy: { createdAt: 'asc' }
    });

    const goldBarSalesRaw = await prisma.goldBarSale.findMany({
        where: {
            ...tenantScope,
            ...(storeId ? { storeId: storeId } : {}),
            createdAt: { gte: startDateTime, lte: endDateTime },
            status: { not: 'cancelled' }
        },
        orderBy: { createdAt: 'asc' }
    });

    const imitationSalesRaw = await prisma.imitationSale.findMany({
        where: {
            ...tenantScope,
            ...(storeId ? { storeId: storeId } : {}),
            createdAt: { gte: startDateTime, lte: endDateTime },
            status: { not: 'cancelled' }
        },
        select: { createdAt: true, grandTotal: true },
        orderBy: { createdAt: 'asc' }
    });

    const creditMemosRaw = await prisma.creditMemo.findMany({
        where: {
            ...tenantScope,
            createdAt: { gte: startDateTime, lte: endDateTime },
            status: { not: 'cancelled' }
        },
        select: { createdAt: true, originalAmount: true },
        orderBy: { createdAt: 'asc' }
    });

    const repairsRaw = await prisma.repair.findMany({
        where: {
            ...tenantScope,
            createdAt: { gte: startDateTime, lte: endDateTime },
            ...(storeId ? { storeId: storeId } : {})
        },
        select: { createdAt: true, actualCost: true, estimatedCost: true, status: true },
        orderBy: { createdAt: 'asc' }
    });

    const onlineOrdersRaw = includeOnline ? await prisma.order.findMany({
        where: {
            ...tenantScope,
            ...(storeId ? { storeId: storeId } : {}),
            createdAt: { gte: startDateTime, lte: endDateTime },
            paymentStatus: 'completed'
        },
        select: { createdAt: true, grandTotal: true },
        orderBy: { createdAt: 'asc' }
    }) : [];

    // Customer tracking
    const uniqueCustomerIds = new Set();
    posOrdersRaw.forEach(order => {
        if (order.customerId) uniqueCustomerIds.add(order.customerId);
    });
    const totalCustomers = uniqueCustomerIds.size;

    // Detailed categorization: Gold Products vs Diamond Products
    let goldProductSalesTotal = 0;
    let goldProductCount = 0;
    let goldProductWeightTotal = 0;

    let diamondProductSalesTotal = 0;
    let diamondProductCount = 0;
    let diamondProductCaratTotal = 0;

    // Data lists for timeline grouping
    const goldTimePoints = [];
    const diamondTimePoints = [];
    const overallTimePoints = [];

    posOrdersRaw.forEach(order => {
        let orderRawGold = 0;
        let orderRawDiamond = 0;
        const grandTotal = Number(order.grandTotal || 0);

        if (order.items && order.items.length > 0) {
            order.items.forEach(item => {
                const prod = item.product;
                const itemTotal = Number(item.totalPrice != null ? item.totalPrice : (Number(item.unitPrice || 0) * (item.quantity || 1)));
                const qty = Number(item.quantity || 1);

                // Identify if product is a genuine Diamond product
                const hasDiamonds = (prod?.stoneDetails || []).some(s =>
                    (s.stoneType || '').trim().toLowerCase() === 'diamond'
                ) || (prod?.productType || '').toLowerCase().includes('diamond');

                if (hasDiamonds) {
                    orderRawDiamond += itemTotal;
                    diamondProductCount += qty;
                    const carats = (prod?.stoneDetails || []).reduce((c, s) => {
                        const isDia = (s.stoneType || '').trim().toLowerCase() === 'diamond';
                        return c + (isDia ? Number(s.carat || 0) : 0);
                    }, 0);
                    diamondProductCaratTotal += carats * qty;
                } else {
                    orderRawGold += itemTotal;
                    goldProductCount += qty;
                    const wt = Number(prod?.metalDetails?.netWeight || prod?.metalDetails?.grossWeight || 0);
                    goldProductWeightTotal += wt * qty;
                }
            });

            // Reconcile order level grandTotal into gold vs diamond revenue
            const totalRaw = orderRawGold + orderRawDiamond;
            let orderGold = 0;
            let orderDiamond = 0;

            if (totalRaw > 0) {
                orderDiamond = Number((grandTotal * (orderRawDiamond / totalRaw)).toFixed(2));
                orderGold = Number((grandTotal - orderDiamond).toFixed(2));
            } else if (orderRawDiamond > 0) {
                orderDiamond = grandTotal;
            } else {
                orderGold = grandTotal;
            }

            diamondProductSalesTotal += orderDiamond;
            goldProductSalesTotal += orderGold;

            if (orderGold > 0) goldTimePoints.push({ createdAt: order.createdAt, amount: orderGold });
            if (orderDiamond > 0) diamondTimePoints.push({ createdAt: order.createdAt, amount: orderDiamond });
        } else {
            // Fallback for orders without item breakdown: attribute to Gold
            goldProductSalesTotal += grandTotal;
            goldProductCount += 1;
            if (grandTotal > 0) goldTimePoints.push({ createdAt: order.createdAt, amount: grandTotal });
        }

        overallTimePoints.push({ createdAt: order.createdAt, amount: grandTotal });
    });

    // Gold Bar totals & time points
    let goldBarSalesTotal = 0;
    let goldBarCount = goldBarSalesRaw.length;
    let goldBarWeightTotal = 0;
    let goldBarQuantityTotal = 0;
    const goldBarTimePoints = [];

    goldBarSalesRaw.forEach(sale => {
        const amt = Number(sale.grandTotal || 0);
        const wt = Number(sale.netWeight || sale.grossWeight || 0);
        const qty = Number(sale.quantity || 1);

        goldBarSalesTotal += amt;
        goldBarWeightTotal += wt;
        goldBarQuantityTotal += qty;

        goldBarTimePoints.push({ createdAt: sale.createdAt, amount: amt });
        overallTimePoints.push({ createdAt: sale.createdAt, amount: amt });
    });

    // Imitation time points into overall
    imitationSalesRaw.forEach(sale => {
        overallTimePoints.push({ createdAt: sale.createdAt, amount: Number(sale.grandTotal || 0) });
    });

    // Repair services totals & time points
    let repairSalesTotal = 0;
    let repairCount = (repairsRaw || []).length;
    const repairTimePoints = [];

    (repairsRaw || []).forEach(r => {
        const amt = Number(r.actualCost != null && Number(r.actualCost) > 0 ? r.actualCost : (r.estimatedCost || 0));
        repairSalesTotal += amt;
        repairTimePoints.push({ createdAt: r.createdAt, amount: amt });
        if (amt > 0) {
            overallTimePoints.push({ createdAt: r.createdAt, amount: amt });
        }
    });

    // Dynamic Chart Grouping Logic
    const diffTime = Math.abs(endDateTime - startDateTime);
    const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));

    const getTimeLabel = (dateObj) => {
        if (diffDays <= 1) {
            const hr = dateObj.getHours();
            return `${hr % 12 || 12}${hr < 12 ? 'am' : 'pm'}`;
        } else if (diffDays <= 7) {
            return dateObj.toLocaleDateString('en-US', { weekday: 'short' });
        } else if (diffDays <= 31) {
            return dateObj.toLocaleDateString('en-US', { day: 'numeric', month: 'short' });
        } else {
            return dateObj.toLocaleDateString('en-US', { month: 'short', year: '2-digit' });
        }
    };

    const sortByTime = (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();

    const groupDataByTime = (data) => {
        const sorted = [...(data || [])].sort(sortByTime);
        const map = new Map();
        sorted.forEach(item => {
            const date = new Date(item.createdAt);
            const label = getTimeLabel(date);
            map.set(label, (map.get(label) || 0) + Number(item.amount || item.grandTotal || item.originalAmount || 0));
        });

        const arr = Array.from(map, ([name, sales]) => ({ name, sales: Math.round(sales) }));
        return arr;
    };

    // Multi-series All Products chart data (chronologically ordered)
    const combinedProductEvents = [
        ...goldTimePoints.map(p => ({ createdAt: p.createdAt, category: 'gold', amount: p.amount })),
        ...diamondTimePoints.map(p => ({ createdAt: p.createdAt, category: 'diamond', amount: p.amount })),
        ...goldBarTimePoints.map(p => ({ createdAt: p.createdAt, category: 'goldBar', amount: p.amount })),
        ...imitationSalesRaw.map(p => ({ createdAt: p.createdAt, category: 'imitation', amount: Number(p.grandTotal || 0) })),
        ...repairTimePoints.map(p => ({ createdAt: p.createdAt, category: 'repair', amount: p.amount }))
    ].sort(sortByTime);

    const allProductsMap = new Map();
    combinedProductEvents.forEach(evt => {
        const date = new Date(evt.createdAt);
        const label = getTimeLabel(date);

        if (!allProductsMap.has(label)) {
            allProductsMap.set(label, { name: label, gold: 0, diamond: 0, goldBar: 0, imitation: 0, repair: 0, total: 0 });
        }
        const entry = allProductsMap.get(label);
        const val = Math.round(Number(evt.amount || 0));
        entry[evt.category] = (entry[evt.category] || 0) + val;
        entry.total = (entry.total || 0) + val;
    });
    const allProductsChart = Array.from(allProductsMap.values());

    // Month-wise aggregation chart
    const monthMap = new Map();
    overallTimePoints.sort(sortByTime).forEach(item => {
        const date = new Date(item.createdAt);
        const monthLabel = date.toLocaleDateString('en-US', { month: 'short', year: '2-digit' });
        if (!monthMap.has(monthLabel)) {
            monthMap.set(monthLabel, { name: monthLabel, sales: 0, orders: 0 });
        }
        const mEntry = monthMap.get(monthLabel);
        mEntry.sales += Math.round(Number(item.amount || 0));
        mEntry.orders += 1;
    });
    const monthWiseChart = Array.from(monthMap.values());

    // Year-wise chart grouping
    const yearMap = new Map();
    overallTimePoints.sort(sortByTime).forEach(item => {
        const date = new Date(item.createdAt);
        const yr = String(date.getFullYear());
        if (!yearMap.has(yr)) {
            yearMap.set(yr, { name: yr, sales: 0, orders: 0 });
        }
        const yrEntry = yearMap.get(yr);
        yrEntry.sales += Math.round(Number(item.amount || 0));
        yrEntry.orders += 1;
    });
    const yearWiseChart = Array.from(yearMap.values()).sort((a, b) => a.name.localeCompare(b.name));

    // Date-wise granular timeline chart
    const dateWiseMap = new Map();
    overallTimePoints.sort(sortByTime).forEach(item => {
        const date = new Date(item.createdAt);
        let label = '';
        if (diffDays <= 1) {
            const hr = date.getHours();
            label = `${hr % 12 || 12}${hr < 12 ? 'am' : 'pm'}`;
        } else {
            label = date.toLocaleDateString('en-US', { day: 'numeric', month: 'short' });
        }

        if (!dateWiseMap.has(label)) {
            dateWiseMap.set(label, { name: label, sales: 0, orders: 0 });
        }
        const dEntry = dateWiseMap.get(label);
        dEntry.sales += Math.round(Number(item.amount || 0));
        dEntry.orders += 1;
    });
    const dateWiseChart = Array.from(dateWiseMap.values());

    const charts = {
        gold: groupDataByTime(goldTimePoints),
        diamond: groupDataByTime(diamondTimePoints),
        goldBar: groupDataByTime(goldBarTimePoints),
        overall: groupDataByTime(overallTimePoints),
        imitation: groupDataByTime(imitationSalesRaw),
        credit: groupDataByTime(creditMemosRaw),
        repair: groupDataByTime(repairTimePoints),
        allProducts: allProductsChart,
        dateWise: dateWiseChart,
        monthWise: monthWiseChart,
        yearWise: yearWiseChart
    };

    // Safe Numeric Conversions (Prisma Decimal handles safely)
    const posOrdersTotalNum = Number(stats._sum.grandTotal || 0);
    const posTaxTotalNum = Number(stats._sum.taxTotal || 0);
    const imitationTotalNum = Number(imitationStats._sum.grandTotal || 0);
    const creditMemoTotalNum = Number(creditMemoStats._sum.originalAmount || 0);

    const combinedTotalSales = posOrdersTotalNum + Number(goldBarSalesTotal || 0) + imitationTotalNum + repairSalesTotal;

    return [{
        totalSales: Number(combinedTotalSales.toFixed(2)),
        posOrdersTotal: Number(posOrdersTotalNum.toFixed(2)),
        orderCount: (stats._count.id || 0) + goldBarCount + (imitationStats._count.id || 0) + repairCount,
        totalGST: Number(posTaxTotalNum.toFixed(2)),

        // Gold Products
        goldProductSalesTotal: Number(goldProductSalesTotal.toFixed(2)),
        goldProductCount,
        goldProductWeightTotal: Number(goldProductWeightTotal.toFixed(3)),

        // Diamond Products
        diamondProductSalesTotal: Number(diamondProductSalesTotal.toFixed(2)),
        diamondProductCount,
        diamondProductCaratTotal: Number(diamondProductCaratTotal.toFixed(3)),

        // Gold Bars
        goldBarSalesTotal: Number(goldBarSalesTotal.toFixed(2)),
        goldBarCount,
        goldBarWeightTotal: Number(goldBarWeightTotal.toFixed(3)),
        goldBarQuantityTotal,

        // Imitation & Credit Memos & Repairs
        imitationSalesTotal: Number(imitationTotalNum.toFixed(2)),
        imitationCount: imitationStats._count.id || 0,
        creditMemoTotal: Number(creditMemoTotalNum.toFixed(2)),
        creditMemoCount: creditMemoStats._count.id || 0,
        repairSalesTotal: Number(repairSalesTotal.toFixed(2)),
        repairCount,

        totalCustomers: totalCustomers || 0,
        charts
    }];
};

const processReturn = async (orderId, returnData, performedBy, tenantId = null) => {
    return await prisma.$transaction(async (tx) => {
        const order = await tx.pOSOrder.findFirst({
            where: { id: orderId, ...(tenantId ? { tenantId } : {}) },
            include: {
                staff: { select: { name: true } },
                store: { include: { invoiceSettings: true } },
                customer: { select: { id: true, name: true, phone: true, email: true, addresses: true } },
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

        if (!order) throw ApiError.notFound('Order not found');
        if (['refunded', 'REFUNDED', 'cancelled'].includes(order.status)) {
            throw ApiError.badRequest(`Cannot process return for order in "${order.status}" status`);
        }

        const returnLines = returnData.items || [];
        if (!Array.isArray(returnLines) || returnLines.length === 0) {
            throw ApiError.badRequest('At least one return item is required');
        }

        const resolvedTenantId = tenantId || order.tenantId;
        await assertPeriodUnlocked(resolvedTenantId, new Date());
        const businessSnapshot = order.businessSnapshot || (await buildBusinessSnapshot({ tx, tenantId: resolvedTenantId, storeId: order.storeId }));

        let grossRefundTotal = 0;
        let subTotalRefund = 0;
        let taxRefundTotal = 0;
        const returnItemsPayload = [];

        for (const returnItem of returnLines) {
            const orderItem = order.items.find(
                (i) => i.id === returnItem.itemId || i.productId === returnItem.productId
            );
            if (!orderItem) throw ApiError.notFound(`Item ${returnItem.itemId || returnItem.productId} not found in order`);

            const qtyToReturn = Number(returnItem.quantity || 1);
            const alreadyReturned = Number(orderItem.returnedQty || 0);
            const remainingQty = Number(orderItem.quantity || 1) - alreadyReturned;
            if (qtyToReturn <= 0 || qtyToReturn > remainingQty) {
                throw ApiError.badRequest(
                    `Cannot return ${qtyToReturn} unit(s) of item "${orderItem.product?.name || orderItem.id}". Already returned: ${alreadyReturned}, returnable: ${remainingQty}`
                );
            }

            // Use original frozen line totals & itemSnapshot rather than live metal rates
            const orderedQty = Math.max(1, Number(orderItem.quantity || 1));
            const perUnitTotal = Number(orderItem.totalPrice || 0) / orderedQty;
            const perUnitTax = Number(orderItem.taxAmount || 0) / orderedQty;
            const lineTotalRefund = roundTo2(perUnitTotal * qtyToReturn);
            const lineTaxRefund = roundTo2(perUnitTax * qtyToReturn);
            const lineSubRefund = roundTo2(lineTotalRefund - lineTaxRefund);

            const snap = orderItem.itemSnapshot || {};
            const makingRefund = roundTo2((Number(snap.makingCharges || 0) / orderedQty) * qtyToReturn);
            const stoneRefund = roundTo2((Number(snap.stoneValue || 0) / orderedQty) * qtyToReturn);
            const baseRefund = roundTo2(Math.max(0, lineSubRefund - makingRefund - stoneRefund));

            grossRefundTotal += lineTotalRefund;
            subTotalRefund += lineSubRefund;
            taxRefundTotal += lineTaxRefund;

            await tx.pOSOrderItem.update({
                where: { id: orderItem.id },
                data: { returnedQty: alreadyReturned + qtyToReturn }
            });

            await inventoryService.updateStock(orderItem.productId, qtyToReturn, {
                type: 'return',
                action: 'SALES_RETURN',
                referenceId: order.id,
                referenceType: 'POSOrderReturn',
                performedBy,
                tenantId: resolvedTenantId,
                storeId: order.storeId,
                notes: `Returned via POS Order #${order.orderNumber}. Reason: ${returnItem.reason || 'Customer return'}`,
                tx
            });

            await tx.product.update({
                where: { id: orderItem.productId },
                data: { status: 'qc_pending', internalState: 'QUARANTINE' }
            });

            returnItemsPayload.push({
                posOrderItemId: orderItem.id,
                productId: orderItem.productId,
                quantity: qtyToReturn,
                baseRefund,
                makingRefund,
                stoneRefund,
                taxRefund: lineTaxRefund,
                totalRefund: lineTotalRefund,
                reason: returnItem.reason || 'Customer return',
                qcOutcome: 'qc_pending'
            });
        }

        const rawDeduction = roundTo2(Math.max(0, Number(returnData.deductionAmount || 0)));
        const deductionAmount = Math.min(rawDeduction, roundTo2(grossRefundTotal));
        const totalRefund = roundTo2(Math.max(0, grossRefundTotal - deductionAmount));
        const refundMethod = returnData.refundMethod || 'cash';

        // Split GST Credit Note tax consistently with original order CGST/SGST vs IGST
        const wasInterState = Number(order.igstTotal || 0) > 0;
        const igstRefund = wasInterState ? roundTo2(taxRefundTotal) : 0;
        const cgstRefund = wasInterState ? 0 : roundTo2(taxRefundTotal / 2);
        const sgstRefund = wasInterState ? 0 : roundTo2(taxRefundTotal - cgstRefund);

        const returnNumber = await nextBranchDocumentNumber({
            tx,
            tenantId: resolvedTenantId,
            storeId: order.storeId,
            docType: 'SALES_RETURN',
            prefix: `${businessSnapshot?.invoicePrefix || 'SR'}-SR`,
            padLength: 4
        });

        const creditNoteNumber = await nextBranchDocumentNumber({
            tx,
            tenantId: resolvedTenantId,
            storeId: order.storeId,
            docType: 'CREDIT_NOTE',
            prefix: `${businessSnapshot?.invoicePrefix || 'CN'}-CN`,
            padLength: 4
        });

        let issuedCreditMemoId = null;
        if (refundMethod === 'credit_memo') {
            if (!order.customerId) throw ApiError.badRequest('Customer ID is required to issue Store Credit Memo');
            const memoId = await nextBranchDocumentNumber({
                tx,
                tenantId: resolvedTenantId,
                storeId: order.storeId,
                docType: 'CREDIT_MEMO',
                prefix: `${businessSnapshot?.invoicePrefix || 'CM'}-CM`,
                padLength: 4
            });
            const memo = await tx.creditMemo.create({
                data: {
                    tenantId: resolvedTenantId,
                    memoId,
                    customerId: order.customerId,
                    shopId: order.store?.shop_id || null,
                    sourceType: 'sales_return',
                    sourcePosOrderId: order.id,
                    originalAmount: totalRefund,
                    balance: totalRefund,
                    paymentMethod: 'sales_return',
                    notes: `Store Credit from Return ${returnNumber} / GST CN ${creditNoteNumber} (Inv ${order.orderNumber})`,
                    createdById: performedBy,
                    businessSnapshot
                }
            });
            issuedCreditMemoId = memo.id;
        }

        const returnRecord = await tx.pOSOrderReturn.create({
            data: {
                tenantId: resolvedTenantId,
                storeId: order.storeId,
                posOrderId: order.id,
                returnNumber,
                creditNoteNumber,
                issuedCreditMemoId,
                refundMethod,
                subTotalRefund: roundTo2(subTotalRefund),
                taxRefund: roundTo2(taxRefundTotal),
                cgstRefund,
                sgstRefund,
                igstRefund,
                deductionAmount,
                totalRefund,
                qcStatus: 'qc_pending',
                approvedById: returnData.approvedById || performedBy,
                performedById: performedBy,
                businessSnapshot,
                items: { create: returnItemsPayload }
            },
            include: { items: true }
        });

        // Reuse Invoice model for GST Credit Note (Section 34 compliance)
        await tx.invoice.create({
            data: {
                tenantId: resolvedTenantId,
                storeId: order.storeId,
                invoiceNumber: creditNoteNumber,
                invoiceType: 'CREDIT_NOTE',
                parentInvoiceId: order.id,
                cgstAmount: cgstRefund,
                sgstAmount: sgstRefund,
                igstAmount: igstRefund,
                placeOfSupplyStateCode: order.placeOfSupplyStateCode || null,
                businessSnapshot
            }
        });

        if (refundMethod === 'cash' && cashbookService.updateCashbookOnEventPrisma) {
            await cashbookService.updateCashbookOnEventPrisma(order.storeId, totalRefund, 'cash', 'refund', tx);
        } else if (['credit', 'credit_memo'].includes(refundMethod)) {
            if (!order.customerId) throw ApiError.badRequest('Customer ID is required for Store Credit refund');
            if (ledgerService.recordTransactionPrisma) {
                await ledgerService.recordTransactionPrisma({
                    tenantId: resolvedTenantId,
                    storeId: order.storeId,
                    customerId: order.customerId,
                    type: 'credit',
                    amount: totalRefund,
                    transactionType: 'return',
                    referenceId: returnRecord.id,
                    referenceModel: 'POSOrderReturn',
                    paymentMethod: refundMethod,
                    notes: `Return ${returnNumber} / GST Credit Note ${creditNoteNumber} against ${order.orderNumber}`,
                    performedBy
                }, tx);
            }
        }

        // Balanced Double-Entry Accounting Reversal (Sales + Tax Debits vs Refund Tender Credit)
        const revAcct = [];
        if (subTotalRefund > 0) {
            revAcct.push({ accountCode: '4001_SALES', accountName: 'jewellery Sales Returns', debit: roundTo2(subTotalRefund), credit: 0 });
        }
        if (taxRefundTotal > 0) {
            revAcct.push({ accountCode: '2200_GST_OUTPUT', accountName: 'GST Output Reversal (CN)', debit: roundTo2(taxRefundTotal), credit: 0 });
        }
        const refundCreditCode =
            refundMethod === 'cash'
                ? '1001_CASH'
                : ['card', 'upi', 'bank', 'neft', 'rtgs'].includes(refundMethod)
                    ? '1002_BANK'
                    : refundMethod === 'credit_memo'
                        ? '2100_CUSTOMER_ADVANCE'
                        : '1200_AR';
        const refundCreditName =
            refundCreditCode === '1001_CASH'
                ? 'Branch Cash Refund'
                : refundCreditCode === '1002_BANK'
                    ? 'Branch Bank Refund'
                    : refundCreditCode === '2100_CUSTOMER_ADVANCE'
                        ? 'Customer Store Credit Note'
                        : 'Accounts Receivable Adjustment';

        if (totalRefund > 0) {
            revAcct.push({ accountCode: refundCreditCode, accountName: refundCreditName, debit: 0, credit: totalRefund });
        }
        if (deductionAmount > 0) {
            revAcct.push({ accountCode: '4200_RETURN_DEDUCTION', accountName: 'Return Restocking / Melting Deduction', debit: 0, credit: deductionAmount });
        }
        let returnedCostBasis = 0;
        for (const retLine of returnLines) {
            const matchedOrderItem = order.items.find(
                (i) => i.id === retLine.itemId || i.productId === retLine.productId
            );
            const unitCost = Number(matchedOrderItem?.product?.purchasePrice || 0);
            if (unitCost > 0) {
                returnedCostBasis = roundTo2(returnedCostBasis + unitCost * Number(retLine.quantity || 1));
            }
        }
        if (returnedCostBasis > 0) {
            revAcct.push({ accountCode: '1300_INVENTORY', accountName: 'jewellery Inventory (Sales Return)', debit: returnedCostBasis, credit: 0 });
            revAcct.push({ accountCode: '5200_COGS', accountName: 'Cost of jewellery Sold Reversal', debit: 0, credit: returnedCostBasis });
        }
        for (const entry of revAcct) {
            await tx.accountingEntry.create({
                data: {
                    tenantId: resolvedTenantId,
                    storeId: order.storeId,
                    voucherType: 'CREDIT_NOTE',
                    voucherNumber: creditNoteNumber,
                    accountCode: entry.accountCode,
                    accountName: entry.accountName,
                    debit: entry.debit,
                    credit: entry.credit,
                    referenceType: 'POSOrderReturn',
                    referenceId: returnRecord.id,
                    narration: `Sales Return ${returnNumber} / CN ${creditNoteNumber}`,
                    createdById: performedBy
                }
            });
        }

        // Check if entire order is now returned
        const refreshedOrderItems = await tx.pOSOrderItem.findMany({ where: { posOrderId: order.id } });
        const fullyReturned = refreshedOrderItems.every((i) => Number(i.returnedQty || 0) >= Number(i.quantity || 1));

        const updatedNotes = (order.notes || '') + ` | Return:${returnNumber} CN:${creditNoteNumber} Refund:₹${totalRefund}`;
        const updatedOrder = await tx.pOSOrder.update({
            where: { id: order.id },
            data: {
                status: fullyReturned ? 'refunded' : 'partially_refunded',
                notes: updatedNotes
            }
        });

        return {
            order: updatedOrder,
            returnRecord,
            creditNoteNumber,
            issuedCreditMemoId
        };
    }, { maxWait: 10000, timeout: 30000 });
};

/**
 * Inspect returned jewellery in Quarantine and transition to active (restocked), damaged, or melted
 */
const releaseReturnQC = async (returnId, { itemOutcomes = [], outcome = 'restocked', qcNotes = '' }, performedBy, tenantId) => {
    const allowedOutcomes = ['restocked', 'damaged', 'melted'];
    if (!allowedOutcomes.includes(outcome)) {
        throw ApiError.badRequest(`Invalid QC outcome. Allowed: ${allowedOutcomes.join(', ')}`);
    }

    return await prisma.$transaction(async (tx) => {
        const ret = await tx.pOSOrderReturn.findFirst({
            where: { id: returnId, tenantId },
            include: { items: true }
        });
        if (!ret) throw ApiError.notFound('Sales return record not found');

        for (const item of ret.items) {
            const specific = itemOutcomes.find((o) => o.posOrderReturnItemId === item.id || o.productId === item.productId);
            const targetOutcome = specific?.outcome || outcome;
            if (!allowedOutcomes.includes(targetOutcome)) {
                throw ApiError.badRequest(`Invalid item QC outcome: ${targetOutcome}`);
            }
            if (item.qcOutcome && item.qcOutcome !== 'qc_pending' && item.qcOutcome === targetOutcome) {
                continue;
            }

            await tx.pOSOrderReturnItem.update({
                where: { id: item.id },
                data: { qcOutcome: targetOutcome }
            });

            if (targetOutcome === 'restocked') {
                await tx.product.update({
                    where: { id: item.productId },
                    data: { status: 'active', internalState: 'AVAILABLE' }
                });
            } else {
                const prod = await tx.product.findFirst({
                    where: { id: item.productId, tenantId },
                    include: { metalDetails: true }
                });
                await tx.product.update({
                    where: { id: item.productId },
                    data: { status: targetOutcome, internalState: 'QUARANTINE' }
                });
                // Remove from sellable count if damaged/melted
                await inventoryService.updateStock(item.productId, -item.quantity, {
                    type: 'adjustment',
                    action: `QC_${targetOutcome.toUpperCase()}`,
                    referenceId: ret.id,
                    referenceType: 'POSOrderReturn',
                    performedBy,
                    tenantId,
                    storeId: ret.storeId,
                    notes: `QC marked ${targetOutcome}: ${qcNotes}`,
                    tx
                }).catch(() => { });

                const costBasis = roundTo2(Number(prod?.purchasePrice || 0) * Number(item.quantity || 1));
                if (targetOutcome === 'melted' && prod?.metalDetails && tx.rawMetalStock) {
                    const meltedGrams = Number((Number(prod.metalDetails.netWeight || 0) * Number(item.quantity || 1)).toFixed(3));
                    const purity = prod.metalDetails.purity || '22K';
                    const metalType = prod.metalDetails.metalType || 'Gold';
                    if (meltedGrams > 0) {
                        const existingRaw = await tx.rawMetalStock.findFirst({
                            where: { tenantId, storeId: ret.storeId || null, metalType, purity }
                        });
                        if (existingRaw) {
                            await tx.rawMetalStock.update({
                                where: { id: existingRaw.id },
                                data: { balanceGrams: Number((Number(existingRaw.balanceGrams || 0) + meltedGrams).toFixed(3)) }
                            });
                        } else {
                            await tx.rawMetalStock.create({
                                data: {
                                    tenantId,
                                    storeId: ret.storeId || null,
                                    metalType,
                                    purity,
                                    balanceGrams: meltedGrams,
                                    avgCostPerGram: Number((costBasis > 0 ? costBasis / meltedGrams : 0).toFixed(2))
                                }
                            });
                        }
                    }
                    if (costBasis > 0 && tx.accountingEntry) {
                        await tx.accountingEntry.createMany({
                            data: [
                                {
                                    tenantId,
                                    storeId: ret.storeId,
                                    voucherType: 'JOURNAL',
                                    voucherNumber: `QCM-${ret.returnNumber}`,
                                    accountCode: '1310_RAW_METAL',
                                    accountName: 'Raw Metal Stock',
                                    debit: costBasis,
                                    credit: 0,
                                    narration: `Melted return stock reclassified from finished inventory: ${ret.returnNumber}`,
                                    referenceId: ret.id,
                                    referenceType: 'POSOrderReturn',
                                    createdById: performedBy
                                },
                                {
                                    tenantId,
                                    storeId: ret.storeId,
                                    voucherType: 'JOURNAL',
                                    voucherNumber: `QCM-${ret.returnNumber}`,
                                    accountCode: '1300_INVENTORY',
                                    accountName: 'Jewellery Inventory',
                                    debit: 0,
                                    credit: costBasis,
                                    narration: `Melted return stock reclassified from finished inventory: ${ret.returnNumber}`,
                                    referenceId: ret.id,
                                    referenceType: 'POSOrderReturn',
                                    createdById: performedBy
                                }
                            ]
                        });
                    }
                } else if (costBasis > 0 && tx.accountingEntry) {
                    await tx.accountingEntry.createMany({
                        data: [
                            {
                                tenantId,
                                storeId: ret.storeId,
                                voucherType: 'JOURNAL',
                                voucherNumber: `QC-${ret.returnNumber}`,
                                accountCode: '5310_QC_WRITEOFF',
                                accountName: 'Damaged Stock QC Write-Off',
                                debit: costBasis,
                                credit: 0,
                                referenceType: 'POSOrderReturn',
                                referenceId: ret.id,
                                narration: `QC ${targetOutcome} write-off (${ret.returnNumber})`,
                                createdById: performedBy
                            },
                            {
                                tenantId,
                                storeId: ret.storeId,
                                voucherType: 'JOURNAL',
                                voucherNumber: `QC-${ret.returnNumber}`,
                                accountCode: '1300_INVENTORY',
                                accountName: 'jewellery Inventory Removed on QC',
                                debit: 0,
                                credit: costBasis,
                                referenceType: 'POSOrderReturn',
                                referenceId: ret.id,
                                narration: `QC ${targetOutcome} stock credit (${ret.returnNumber})`,
                                createdById: performedBy
                            }
                        ]
                    });
                }
            }
        }

        return await tx.pOSOrderReturn.update({
            where: { id: ret.id },
            data: { qcStatus: outcome, qcNotes },
            include: { items: true }
        });
    });
};

/**
 * Controlled POS Invoice Cancellation with full inventory, memo, scheme & accounting reversal
 */
const cancelPosOrder = async (orderId, reason = 'Cancelled by manager', performedBy, tenantId) => {
    return await prisma.$transaction(async (tx) => {
        const order = await tx.pOSOrder.findFirst({
            where: { id: orderId, tenantId },
            include: { items: true, returns: true }
        });
        if (!order) throw ApiError.notFound('POS Order not found');
        if (order.status === 'cancelled') throw ApiError.badRequest('POS Order is already cancelled');
        if (order.returns && order.returns.length > 0) {
            throw ApiError.badRequest('Cannot cancel an order that already has return records');
        }
        await assertPeriodUnlocked(tenantId, order.createdAt || new Date());

        for (const item of order.items) {
            await inventoryService.updateStock(item.productId, item.quantity, {
                type: 'adjustment',
                action: 'POS_ORDER_CANCEL',
                referenceId: order.id,
                referenceType: 'POSOrder',
                performedBy,
                tenantId,
                storeId: order.storeId,
                notes: `Cancelled POS Order #${order.orderNumber}: ${reason}`,
                tx
            });
            await tx.product.update({
                where: { id: item.productId },
                data: { status: 'active', internalState: 'AVAILABLE' }
            });
        }

        if (Number(order.cashPaid) > 0 && cashbookService.updateCashbookOnEventPrisma) {
            await cashbookService.updateCashbookOnEventPrisma(order.storeId, Number(order.cashPaid), 'cash', 'refund', tx);
        }

        if (Number(order.creditUsed) > 0 && order.customerId && ledgerService.recordTransactionPrisma) {
            await ledgerService.recordTransactionPrisma({
                tenantId,
                storeId: order.storeId,
                customerId: order.customerId,
                type: 'credit',
                amount: Number(order.creditUsed),
                transactionType: 'reversal',
                referenceId: order.id,
                referenceModel: 'POSOrder',
                notes: `Reversal of Udhar on Cancelled Order #${order.orderNumber}`,
                performedBy
            }, tx);
        }

        if (Number(order.loyaltyPointsRedeemed || 0) > 0 && order.customerId) {
            await tx.user.update({
                where: { id: order.customerId },
                data: { loyaltyPoints: { increment: Number(order.loyaltyPointsRedeemed) } }
            }).catch(() => { });
        }

        // Reverse original accounting entries
        const originalAcct = await tx.accountingEntry.findMany({
            where: { tenantId, referenceId: order.id, referenceType: 'POSOrder' }
        });
        for (const orig of originalAcct) {
            await tx.accountingEntry.create({
                data: {
                    tenantId,
                    storeId: orig.storeId,
                    voucherType: 'JOURNAL',
                    voucherNumber: `CXL-${order.orderNumber}`,
                    accountCode: orig.accountCode,
                    accountName: `${orig.accountName} (Cancelled)`,
                    debit: Number(orig.credit || 0),
                    credit: Number(orig.debit || 0),
                    referenceType: 'POSOrderCancel',
                    referenceId: order.id,
                    narration: `Cancel ${order.orderNumber}: ${reason}`,
                    createdById: performedBy
                }
            });
        }

        await tx.audit.create({
            data: {
                tenantId,
                storeId: order.storeId,
                entityType: 'POSOrder',
                entityId: order.id,
                action: 'CANCEL',
                changes: { previousStatus: order.status, reason, grandTotal: order.grandTotal },
                performedById: performedBy
            }
        });

        return await tx.pOSOrder.update({
            where: { id: order.id },
            data: { status: 'cancelled', notes: `${order.notes || ''} | CANCELLED: ${reason}` }
        });
    });
};

const listReturns = async (tenantId, query = {}) => {
    return await prisma.pOSOrderReturn.findMany({
        where: {
            tenantId,
            ...(query.storeId ? { storeId: query.storeId } : {}),
            ...(query.qcStatus ? { qcStatus: query.qcStatus } : {})
        },
        include: {
            posOrder: { select: { id: true, orderNumber: true, customerId: true } },
            items: true
        },
        orderBy: { createdAt: 'desc' }
    });
};

const updateOrder = async (orderId, orderData) => {
    return await prisma.$transaction(async (tx) => {
        const existingOrder = await tx.pOSOrder.findFirst({
            where: { id: orderId, ...(orderData.tenantId ? { tenantId: orderData.tenantId } : {}) },
            include: { items: true }
        });
        if (!existingOrder) throw new ApiError(404, 'Order not found');
        if (['cancelled', 'returned'].includes(String(existingOrder.status || '').toLowerCase())) {
            throw new ApiError(400, `Cannot edit POS order in ${existingOrder.status} status`);
        }
        await assertPeriodUnlocked(existingOrder.tenantId, existingOrder.createdAt || new Date());

        for (const item of existingOrder.items) {
            await inventoryService.updateStock(item.productId, item.quantity, {
                type: 'adjustment',
                action: 'POS_ORDER_EDIT',
                referenceId: existingOrder.id,
                performedBy: orderData.billedBy,
                tenantId: existingOrder.tenantId,
                storeId: existingOrder.storeId,
                notes: 'Restored stock for POS order edit',
                tx
            });
            await tx.product.update({
                where: { id: item.productId },
                data: { status: 'active' }
            });
        }

        // Delete old items
        await tx.pOSOrderItem.deleteMany({ where: { posOrderId: orderId } });

        // Calculate new payments
        let totalCash = 0;
        let totalCard = 0;
        let totalUpi = 0;
        let totalCredit = 0;

        for (const payment of orderData.payments || []) {
            const amt = Number(payment.amount || 0);
            if (payment.method === 'cash') totalCash += amt;
            else if (payment.method === 'upi') totalUpi += amt;
            else if (['card', 'online', 'bank_transfer', 'neft_rtgs', 'neft', 'rtgs', 'cheque'].includes(payment.method)) totalCard += amt;
            else if (payment.method === 'credit' || payment.method === 'udhar') totalCredit += amt;
        }

        // Update the order details
        const resolvedTaxTotal = Number(orderData.totalGST ?? orderData.taxTotal ?? 0);
        const isIgstOrder = Boolean(Number(existingOrder.igstTotal || 0) > 0 || orderData.isIgst);
        const cgstTotal = isIgstOrder ? 0 : roundTo2(resolvedTaxTotal / 2);
        const sgstTotal = isIgstOrder ? 0 : roundTo2(resolvedTaxTotal - cgstTotal);
        const igstTotal = isIgstOrder ? roundTo2(resolvedTaxTotal) : 0;
        const updatedOrder = await tx.pOSOrder.update({
            where: { id: orderId },
            data: {
                customerId: orderData.customerId || null,
                staffId: orderData.billedBy,
                subTotal: orderData.subTotal || 0,
                taxTotal: resolvedTaxTotal,
                cgstTotal,
                sgstTotal,
                igstTotal,
                discountTotal: orderData.discount || 0,
                grandTotal: orderData.grandTotal || 0,
                cashPaid: totalCash,
                cardPaid: totalCard,
                upiPaid: totalUpi,
                creditUsed: totalCredit,
                notes: orderData.notes,
                items: {
                    create: orderData.items.map(item => ({
                        productId: item.product || item.productId || item.id, // accommodate payload formats
                        quantity: Math.max(1, Number(item.quantity || 1)),
                        unitPrice: item.price || item.unitPrice || 0,
                        metalRate: item.goldRateAtTime || item.metalRate || orderData.metalRate || orderData.currentRate || 0,
                        discount: item.discount || 0,
                        taxAmount: item.taxAmount || 0,
                        totalPrice: item.totalAmount || item.totalPrice || 0
                    }))
                }
            },
            include: {
                items: {
                    include: {
                        product: { select: { id: true, purchasePrice: true } }
                    }
                }
            }
        });

        // Deduct new stock
        for (const item of updatedOrder.items) {
            await inventoryService.updateStock(item.productId, -item.quantity, {
                type: 'sale',
                action: 'POS_ORDER_EDIT',
                referenceId: updatedOrder.id,
                performedBy: orderData.billedBy,
                tenantId: existingOrder.tenantId,
                storeId: existingOrder.storeId,
                notes: 'Sold via Edited POS Order',
                tx
            });
            await tx.product.update({
                where: { id: item.productId },
                data: { status: 'sold' }
            });
        }

        // Reconcile Ledgers / Cashbook
        const cashDiff = totalCash - Number(existingOrder.cashPaid);
        if (cashDiff !== 0 && cashbookService.updateCashbookOnEventPrisma) {
            await cashbookService.updateCashbookOnEventPrisma(existingOrder.storeId, cashDiff, 'cash', cashDiff > 0 ? 'sale' : 'refund', tx);
        }

        const onlineDiff = (totalCard + totalUpi) - (Number(existingOrder.cardPaid || 0) + Number(existingOrder.upiPaid || 0));
        if (onlineDiff !== 0 && cashbookService.updateCashbookOnEventPrisma) {
            await cashbookService.updateCashbookOnEventPrisma(existingOrder.storeId, onlineDiff, 'upi', onlineDiff > 0 ? 'sale' : 'refund', tx);
        }

        const creditDiff = totalCredit - Number(existingOrder.creditUsed);
        if (creditDiff !== 0) {
            if (!orderData.customerId && creditDiff > 0) throw new Error('Customer ID required for credit sales');
            if (cashbookService.updateCashbookOnEventPrisma) {
                await cashbookService.updateCashbookOnEventPrisma(existingOrder.storeId, creditDiff, 'credit', creditDiff > 0 ? 'sale' : 'refund', tx);
            }
            if (ledgerService.recordTransactionPrisma && orderData.customerId) {
                await ledgerService.recordTransactionPrisma({
                    tenantId: existingOrder.tenantId,
                    storeId: existingOrder.storeId,
                    customerId: orderData.customerId,
                    type: creditDiff > 0 ? 'debit' : 'credit',
                    amount: Math.abs(creditDiff),
                    transactionType: 'sale',
                    referenceId: updatedOrder.id,
                    referenceModel: 'POSOrder',
                    notes: 'Credit adjustment for POS Order Edit',
                    performedBy: orderData.billedBy
                }, tx);
            }
        }

        // Reverse prior GL entries for this order (net-zero per account so multiple edits remain exact)
        if (tx.accountingEntry) {
            const priorAcct = await tx.accountingEntry.findMany({
                where: {
                    tenantId: existingOrder.tenantId,
                    referenceId: existingOrder.id,
                    referenceType: { in: ['POSOrder', 'POSOrderEdit', 'POSOrderEditReversal'] }
                }
            });
            const netByAccount = new Map();
            for (const row of priorAcct) {
                const key = row.accountCode;
                const prev = netByAccount.get(key) || { accountCode: row.accountCode, accountName: row.accountName, net: 0 };
                prev.net = roundTo2(prev.net + Number(row.debit || 0) - Number(row.credit || 0));
                netByAccount.set(key, prev);
            }
            for (const acc of netByAccount.values()) {
                if (Math.abs(acc.net) <= 0.009) continue;
                await tx.accountingEntry.create({
                    data: {
                        tenantId: existingOrder.tenantId,
                        storeId: existingOrder.storeId,
                        voucherType: 'JOURNAL',
                        voucherNumber: `REV-${existingOrder.orderNumber}`,
                        accountCode: acc.accountCode,
                        accountName: `${acc.accountName} (Edit Reversal)`,
                        debit: acc.net < 0 ? roundTo2(Math.abs(acc.net)) : 0,
                        credit: acc.net > 0 ? roundTo2(acc.net) : 0,
                        referenceType: 'POSOrderEditReversal',
                        referenceId: existingOrder.id,
                        narration: `Reverse prior GL before POS Order ${existingOrder.orderNumber} edit`,
                        createdById: orderData.billedBy
                    }
                });
            }

            // Re-post balanced GL entries for updated order
            const editEntries = [];
            if (totalCash > 0) editEntries.push({ accountCode: '1001_CASH', accountName: 'Branch Cash in Hand', debit: roundTo2(totalCash), credit: 0 });
            if (totalCard + totalUpi > 0) editEntries.push({ accountCode: '1002_BANK', accountName: 'Branch Bank / Card / UPI', debit: roundTo2(totalCard + totalUpi), credit: 0 });
            if (totalCredit > 0) editEntries.push({ accountCode: '1200_AR', accountName: 'Accounts Receivable (Udhar)', debit: roundTo2(totalCredit), credit: 0 });
            const netSaleRev = Math.max(0, roundTo2(Number(updatedOrder.grandTotal) - Number(updatedOrder.taxTotal)));
            if (netSaleRev > 0) editEntries.push({ accountCode: '4001_SALES', accountName: 'jewellery Sales Revenue', debit: 0, credit: netSaleRev });
            if (Number(updatedOrder.taxTotal) > 0) editEntries.push({ accountCode: '2200_GST_OUTPUT', accountName: 'GST Output Payable', debit: 0, credit: roundTo2(updatedOrder.taxTotal) });

            const editTenderTotal = roundTo2(totalCash + totalCard + totalUpi + totalCredit);
            const editDiff = roundTo2(Number(updatedOrder.grandTotal) - editTenderTotal);
            if (Math.abs(editDiff) > 0.01 && Math.abs(editDiff) <= 10) {
                editEntries.push({
                    accountCode: '5030_ROUNDOFF',
                    accountName: 'Invoice Round-Off Adjustment',
                    debit: editDiff > 0 ? editDiff : 0,
                    credit: editDiff < 0 ? Math.abs(editDiff) : 0
                });
            }
            const editCostBasis = roundTo2(
                (updatedOrder.items || []).reduce((sum, it) => {
                    const unitCost = Number(it.product?.purchasePrice || 0);
                    return sum + (unitCost > 0 ? unitCost * Number(it.quantity || 1) : 0);
                }, 0)
            );
            if (editCostBasis > 0) {
                editEntries.push({ accountCode: '5200_COGS', accountName: 'Cost of jewellery Sold', debit: editCostBasis, credit: 0 });
                editEntries.push({ accountCode: '1300_INVENTORY', accountName: 'jewellery Inventory', debit: 0, credit: editCostBasis });
            }
            for (const entry of editEntries) {
                await tx.accountingEntry.create({
                    data: {
                        tenantId: existingOrder.tenantId,
                        storeId: existingOrder.storeId,
                        voucherType: 'SALES',
                        voucherNumber: existingOrder.orderNumber,
                        accountCode: entry.accountCode,
                        accountName: entry.accountName,
                        debit: entry.debit,
                        credit: entry.credit,
                        referenceType: 'POSOrderEdit',
                        referenceId: updatedOrder.id,
                        narration: `Edited POS Sale ${existingOrder.orderNumber}`,
                        createdById: orderData.billedBy
                    }
                });
            }
        }

        if (tx.audit) {
            await tx.audit.create({
                data: {
                    tenantId: existingOrder.tenantId,
                    storeId: existingOrder.storeId,
                    entityType: 'POSOrder',
                    entityId: updatedOrder.id,
                    action: 'EDIT',
                    changes: {
                        previousGrandTotal: existingOrder.grandTotal,
                        newGrandTotal: updatedOrder.grandTotal
                    },
                    performedById: orderData.billedBy
                }
            });
        }

        return await getOrderById(existingOrder.id, tx);
    }, { maxWait: 10000, timeout: 30000 });
};

const checkUtrAvailability = async (utr, tenantId = null) => {
    const dup = await findDuplicateUtr(prisma, utr, tenantId);
    if (dup && dup.isDuplicate) {
        return { isAvailable: false, message: dup.message, details: dup };
    }
    return { isAvailable: true, message: 'UTR number is available and valid.' };
};

module.exports = {
    createOrder,
    updateOrder,
    getStoreOrders,
    getOrderById,
    getStoreAnalytics,
    processReturn,
    releaseReturnQC,
    cancelPosOrder,
    listReturns,
    calculateCartPrice,
    checkUtrAvailability
};
