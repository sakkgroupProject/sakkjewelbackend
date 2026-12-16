const prisma = require('../../config/prisma');
const { cacheHelper } = require('../../config');
const { CACHE_KEYS } = require('../../utils/constants');
const { recordTransactionPrisma } = require('../accounting/customer-ledger.service');
const cashbookService = require('../accounting/cashbook.service');
const ApiResponse = require('../../utils/ApiResponse');
const ApiError = require('../../utils/ApiError');
const { parseDateRangeFilter } = require('../../utils/dateRange');
const { asyncHandler } = require('../../middlewares/error.middleware');
const { validateAndCheckDuplicateUtr, isNeftOrBankTransfer } = require('../../utils/utrValidator');
const { generateCreditMemoNumber } = require('../../utils/invoiceNumberGenerator');
const { nextBranchDocumentNumber, buildBusinessSnapshot, resolveBranchIdForTenant } = require('../../utils/businessSnapshot');
const { sendEmail } = require('../../jobs/email.job');
const { generateCreditMemoEmail } = require('../../utils/emailTemplates');

// Get all Credit Memos (Admin)
const getAllCreditMemos = asyncHandler(async (req, res) => {
    const page = parseInt(req.query.page, 10) || 1;
    const limit = parseInt(req.query.limit, 10) || 10;
    const skip = (page - 1) * limit;

    const where = { tenantId: req.tenantId };
    if (req.branchId && !req.membership?.canAccessAllBranches) {
        where.shopId = req.shopCode || req.branchId;
    } else if (req.shopCode && req.query.branchOnly === 'true') {
        where.shopId = req.shopCode;
    }
    if (req.query.status) where.status = req.query.status;
    if (req.query.startDate || req.query.endDate) {
        where.createdAt = parseDateRangeFilter(req.query.startDate, req.query.endDate);
    } else if (req.query.date) {
        where.createdAt = parseDateRangeFilter(req.query.date, req.query.date);
    }
    if (req.query.search) {
        where.OR = [
            { memoId: { contains: req.query.search, mode: 'insensitive' } },
            { customer: { name: { contains: req.query.search, mode: 'insensitive' } } },
            { customer: { phone: { contains: req.query.search, mode: 'insensitive' } } }
        ];
    }

    const total = await prisma.creditMemo.count({ where });
    const creditMemos = await prisma.creditMemo.findMany({
        where,
        include: {
            customer: { select: { name: true, phone: true, email: true, addresses: true, panNumber: true, gstNumber: true } },
            createdBy: { select: { name: true } }
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit
    });


    // Enrich linkedItems with product details
    const productIds = new Set();
    creditMemos.forEach(memo => {
        if (memo.linkedItems && Array.isArray(memo.linkedItems)) {
            memo.linkedItems.forEach(item => {
                if (item.product) productIds.add(item.product);
            });
        }
    });

    if (productIds.size > 0) {
        const products = await prisma.product.findMany({
            where: { id: { in: Array.from(productIds) }, tenantId: req.tenantId },
            include: { metalDetails: true, stoneDetails: true }
        });
        const productMap = {};
        products.forEach(p => productMap[p.id] = p);

        creditMemos.forEach(memo => {
            if (memo.linkedItems && Array.isArray(memo.linkedItems)) {
                memo.linkedItems = memo.linkedItems.map(item => ({
                    ...item,
                    product: productMap[item.product] || { id: item.product, name: 'Unknown Product' }
                }));
            }
        });
    }

    ApiResponse.paginated(creditMemos, page, limit, total).send(res);
});

// Search active memos for POS
const searchActiveMemos = asyncHandler(async (req, res) => {
    const { term } = req.params;

    const memos = await prisma.creditMemo.findMany({
        where: {
            tenantId: req.tenantId,
            OR: [
                { memoId: term },
                { customer: { phone: term } }
            ],
            status: { in: ['active', 'partially_used'] },
            balance: { gt: 0 }
        },
        include: {
            customer: { select: { name: true, phone: true, email: true } }
        }
    });

    // Enrich linkedItems with product details for POS
    const productIds = new Set();
    memos.forEach(memo => {
        if (memo.linkedItems && Array.isArray(memo.linkedItems)) {
            memo.linkedItems.forEach(item => {
                if (item.product) productIds.add(item.product);
            });
        }
    });

    if (productIds.size > 0) {
        const products = await prisma.product.findMany({
            where: { id: { in: Array.from(productIds) }, tenantId: req.tenantId },
            include: { metalDetails: true, stoneDetails: true }
        });
        const productMap = {};
        products.forEach(p => productMap[p.id] = p);

        memos.forEach(memo => {
            if (memo.linkedItems && Array.isArray(memo.linkedItems)) {
                memo.linkedItems = memo.linkedItems.map(item => ({
                    ...item,
                    product: productMap[item.product] || { id: item.product, name: 'Unknown Product' }
                }));
            }
        });
    }

    ApiResponse.success(memos, 'Active Credit Memos found').send(res);
});

const { toPureGoldGrams, parseKarat } = require('../../utils/purityHelper');

// Create new Credit Memo
const createCreditMemo = asyncHandler(async (req, res) => {
    const {
        customer,
        originalAmount,
        paymentMethod,
        notes,
        shop_id,
        linkedItems,
        isRateLocked,
        lockedGoldRate,
        referencePurity,
        exchangePurity,
        exchangeWeight,
        holdGoldGrams,
        lockedGrams: reqLockedGrams
    } = req.body;

    if (!customer || !paymentMethod) {
        return ApiResponse.error('Customer ID and paymentMethod are required', 400).send(res);
    }
    const { assertPeriodUnlocked } = require('../accounting/accounting.service');
    await assertPeriodUnlocked(req.tenantId, new Date());

    // Credit memos for advance/booking always use 22K benchmark; gold_exchange can record the exchanged old-gold purity
    const purityToUse = paymentMethod === 'gold_exchange' ? (referencePurity || exchangePurity || '22K') : '22K';
    let effectiveLockedRate = lockedGoldRate ? Number(lockedGoldRate) : null;
    const requestedHoldGrams = Number(holdGoldGrams || reqLockedGrams || 0);

    let finalAmount = Number(originalAmount) || 0;
    if (paymentMethod === 'gold_exchange' && exchangeWeight && effectiveLockedRate && finalAmount === 0) {
        finalAmount = Number((Number(exchangeWeight) * effectiveLockedRate).toFixed(2));
    } else if (finalAmount === 0 && requestedHoldGrams > 0 && effectiveLockedRate) {
        finalAmount = Number(((requestedHoldGrams * effectiveLockedRate) * 0.5).toFixed(2));
    }

    if (finalAmount <= 0 && (!exchangeWeight || Number(exchangeWeight) <= 0) && requestedHoldGrams <= 0) {
        return ApiResponse.error('Credit Memo amount, exchange weight, or gold hold quantity must be greater than 0', 400).send(res);
    }

    let finalNotes = notes || '';
    if (isNeftOrBankTransfer(paymentMethod)) {
        const rawUtr = req.body.utrNumber || (notes && notes.match(/UTR:([A-Za-z0-9_-]+)/)?.[1]);
        const cleanUtr = await validateAndCheckDuplicateUtr(prisma, rawUtr, paymentMethod.toUpperCase(), req.tenantId);
        finalNotes = (finalNotes ? finalNotes + '\n' : '') + `UTR:${cleanUtr}`;
    }

    const validLinkedItems = linkedItems ? linkedItems.filter(item => item.product) : [];

    const tenantId = req.tenantId;
    const storeId = req.branchId || null;
    const resolvedShopCode = req.shopCode || shop_id || 'MAIN';

    if (customer) {
        const customerExists = await prisma.user.findFirst({
            where: { id: customer, tenantId },
            select: { id: true }
        });
        if (!customerExists) {
            throw ApiError.notFound('Customer not found in your shop');
        }
    }

    const creditMemo = await prisma.$transaction(async (tx) => {
        let metalCode = 'GEN';
        if (validLinkedItems && validLinkedItems.length > 0) {
            const firstProduct = await tx.product.findFirst({
                where: { id: validLinkedItems[0].product, tenantId },
                include: { metalDetails: true }
            });
            if (firstProduct) {
                if (firstProduct.metalDetails && firstProduct.metalDetails.metalType) {
                    metalCode = firstProduct.metalDetails.metalType.replace(/[^A-Za-z0-9]/g, '').substring(0, 4).toUpperCase();
                } else if (firstProduct.name) {
                    metalCode = firstProduct.name.replace(/[^A-Za-z0-9]/g, '').substring(0, 4).toUpperCase();
                }
            }
        }

        const effectiveStoreId = await resolveBranchIdForTenant({
            tx,
            tenantId,
            storeId
        });
        const businessSnapshot = await buildBusinessSnapshot({ tx, tenantId, storeId: effectiveStoreId });
        const memoId = effectiveStoreId
            ? await nextBranchDocumentNumber({
                tx,
                tenantId,
                storeId: effectiveStoreId,
                docType: 'CREDIT_MEMO',
                prefix: `${businessSnapshot?.invoicePrefix || resolvedShopCode}-CM`,
                padLength: 4
            })
            : await generateCreditMemoNumber(tx, tenantId);

        if (!effectiveLockedRate) {
            const latestGoldRate = await tx.goldRate.findFirst({
                where: {
                    tenantId,
                    metal: 'gold',
                    purity: { equals: purityToUse, mode: 'insensitive' }
                },
                orderBy: [{ effectiveDate: 'desc' }, { createdAt: 'desc' }]
            });
            if (latestGoldRate) {
                effectiveLockedRate = Number(latestGoldRate.ratePerGram);
            } else {
                const base22k = await tx.goldRate.findFirst({
                    where: { tenantId, metal: 'gold', purity: { equals: '22K', mode: 'insensitive' } },
                    orderBy: [{ effectiveDate: 'desc' }, { createdAt: 'desc' }]
                });
                if (base22k) {
                    const karat = parseKarat(purityToUse);
                    effectiveLockedRate = Number(((Number(base22k.ratePerGram) * karat) / 22).toFixed(2));
                }
            }
        }

        if (!effectiveLockedRate || effectiveLockedRate <= 0) {
            throw ApiError.badRequest(`Unable to determine gold rate for purity ${purityToUse}. Please enter rate manually.`);
        }

        const additionalCash = Math.max(0, Number(req.body.cashAmount || 0));
        const lossPct = paymentMethod === 'gold_exchange'
            ? Math.max(0, Math.min(25, Number(req.body.meltingLossPct || 0)))
            : 0;
        const grossExchangeWt = Number(exchangeWeight || 0);
        const netMeltedGrams = paymentMethod === 'gold_exchange' && grossExchangeWt > 0
            ? Number((grossExchangeWt * (1 - lossPct / 100)).toFixed(4))
            : 0;

        // If gold exchange, calculate gold value using net melted grams (after assay/melting deduction)
        let exchangeGoldValue = 0;
        if (paymentMethod === 'gold_exchange' && grossExchangeWt > 0) {
            exchangeGoldValue = Number((netMeltedGrams * effectiveLockedRate).toFixed(2));
            finalAmount = Number((exchangeGoldValue + additionalCash).toFixed(2));
            const meltTag = lossPct > 0
                ? `${grossExchangeWt.toFixed(3)}g Gross - ${lossPct}% Melting = ${netMeltedGrams.toFixed(3)}g Net`
                : `${grossExchangeWt.toFixed(3)}g`;
            if (additionalCash > 0 || lossPct > 0) {
                finalNotes = `Deposit Breakdown: ${meltTag} Old ${purityToUse} Gold (₹${exchangeGoldValue.toLocaleString('en-IN')})${additionalCash > 0 ? ` + ₹${additionalCash.toLocaleString('en-IN')} Cash/Online` : ''}\n` + finalNotes;
            }
        }

        // Calculate exact locked grams in selected reference purity and pure gold (24K)
        let lockedGrams = 0;
        if (paymentMethod === 'gold_exchange' && grossExchangeWt > 0) {
            const cashGrams = (additionalCash > 0 && effectiveLockedRate > 0) ? Number((additionalCash / effectiveLockedRate).toFixed(4)) : 0;
            lockedGrams = Number((netMeltedGrams + cashGrams).toFixed(4));
        } else if (requestedHoldGrams > 0) {
            lockedGrams = Number(requestedHoldGrams.toFixed(4));
            const totalGoldCommitment = Number((lockedGrams * effectiveLockedRate).toFixed(2));
            const holdNote = `Rate-Lock Hold Booking: ${lockedGrams}g of ${purityToUse} @ ₹${effectiveLockedRate}/g (Total Gold Commitment: ₹${totalGoldCommitment.toLocaleString('en-IN')}) | Advance Deposit: ₹${finalAmount.toLocaleString('en-IN')}`;
            finalNotes = finalNotes ? `${holdNote}\n${finalNotes}` : holdNote;
        } else {
            lockedGrams = Number((finalAmount / effectiveLockedRate).toFixed(4));
        }

        const lockedPureGrams = Number(toPureGoldGrams(lockedGrams, purityToUse).toFixed(4));

        const creditMemo = await tx.creditMemo.create({
            data: {
                tenantId,
                memoId,
                customerId: customer,
                originalAmount: finalAmount,
                balance: finalAmount,
                paymentMethod,
                notes: finalNotes,
                linkedItems: validLinkedItems,
                shopId: resolvedShopCode,
                createdById: req.user.id,
                businessSnapshot,
                isRateLocked: true,
                referencePurity: purityToUse,
                lockedGoldRate: effectiveLockedRate,
                lockedGrams: lockedGrams,
                remainingGrams: lockedGrams,
                lockedPureGrams: lockedPureGrams,
                remainingPureGrams: lockedPureGrams,
                exchangePurity: purityToUse,
                exchangeWeight: exchangeWeight ? Number(exchangeWeight) : null,
                meltingLossPct: lossPct,
                netMeltedGrams: netMeltedGrams > 0 ? netMeltedGrams : null
            },
            include: {
                createdBy: { select: { id: true, name: true } }
            }
        });

        // Auto-credit net melted old gold into branch RawMetalStock & Inventory Ledger
        if (paymentMethod === 'gold_exchange' && netMeltedGrams > 0 && tx.rawMetalStock) {
            const existingRaw = await tx.rawMetalStock.findFirst({
                where: { tenantId, storeId: storeId || null, metalType: 'Gold', purity: purityToUse }
            });
            if (existingRaw) {
                const prevWt = Number(existingRaw.balanceGrams || 0);
                const prevCost = prevWt * Number(existingRaw.avgCostPerGram || 0);
                const newWt = Number((prevWt + netMeltedGrams).toFixed(3));
                const newAvg = newWt > 0 ? Number(((prevCost + exchangeGoldValue) / newWt).toFixed(2)) : effectiveLockedRate;
                await tx.rawMetalStock.update({
                    where: { id: existingRaw.id },
                    data: { balanceGrams: newWt, avgCostPerGram: newAvg }
                });
            } else {
                await tx.rawMetalStock.create({
                    data: {
                        tenantId,
                        storeId: storeId || null,
                        metalType: 'Gold',
                        purity: purityToUse,
                        balanceGrams: netMeltedGrams,
                        avgCostPerGram: effectiveLockedRate
                    }
                });
            }
            if (tx.accountingEntry && exchangeGoldValue > 0) {
                await tx.accountingEntry.createMany({
                    data: [
                        {
                            tenantId,
                            storeId,
                            voucherType: 'PURCHASE',
                            voucherNumber: memoId,
                            accountCode: '1300_INVENTORY',
                            accountName: 'Old Gold Melted Raw Inventory',
                            debit: exchangeGoldValue,
                            credit: 0,
                            referenceType: 'CreditMemo',
                            referenceId: creditMemo.id,
                            narration: `Old ${purityToUse} gold ${netMeltedGrams}g received via ${memoId}`,
                            createdById: req.user.id
                        },
                        {
                            tenantId,
                            storeId,
                            voucherType: 'PURCHASE',
                            voucherNumber: memoId,
                            accountCode: '2100_CUSTOMER_ADVANCE',
                            accountName: 'Customer Exchange Credit Liability',
                            debit: 0,
                            credit: exchangeGoldValue,
                            referenceType: 'CreditMemo',
                            referenceId: creditMemo.id,
                            narration: `Exchange credit issued via ${memoId}`,
                            createdById: req.user.id
                        }
                    ]
                });
            }
        }

        const cashReceiptAmt = paymentMethod === 'gold_exchange' ? additionalCash : finalAmount;
        if (cashReceiptAmt > 0) {
            if (storeId && cashbookService.updateCashbookOnEventPrisma) {
                const cbMode = paymentMethod === 'cash' ? 'cash' : (['card', 'upi', 'bank', 'neft', 'rtgs', 'neft_rtgs'].includes(paymentMethod) ? 'upi' : 'cash');
                await cashbookService.updateCashbookOnEventPrisma(storeId, cashReceiptAmt, cbMode, 'sale', tx);
            }
            if (tx.accountingEntry) {
                const debitCode = paymentMethod === 'cash' || paymentMethod === 'gold_exchange' ? '1001_CASH' : '1002_BANK';
                const debitName = debitCode === '1001_CASH' ? 'Branch Cash in Hand' : 'Branch Bank Account';
                await tx.accountingEntry.createMany({
                    data: [
                        {
                            tenantId,
                            storeId: storeId || null,
                            voucherType: 'RECEIPT',
                            voucherNumber: memoId,
                            accountCode: debitCode,
                            accountName: debitName,
                            debit: cashReceiptAmt,
                            credit: 0,
                            referenceType: 'CreditMemo',
                            referenceId: creditMemo.id,
                            narration: `Customer advance received for ${memoId}`,
                            createdById: req.user.id
                        },
                        {
                            tenantId,
                            storeId: storeId || null,
                            voucherType: 'RECEIPT',
                            voucherNumber: memoId,
                            accountCode: '2100_CUSTOMER_ADVANCE',
                            accountName: 'Customer Advance / Credit Memo Liability',
                            debit: 0,
                            credit: cashReceiptAmt,
                            referenceType: 'CreditMemo',
                            referenceId: creditMemo.id,
                            narration: `Advance liability issued via ${memoId}`,
                            createdById: req.user.id
                        }
                    ]
                });
            }
        }

        if (recordTransactionPrisma) {
            await recordTransactionPrisma({
                tenantId,
                storeId,
                customerId: customer,
                type: 'credit',
                amount: finalAmount,
                transactionType: 'advance_payment',
                referenceId: creditMemo.id,
                referenceModel: 'CreditMemo',
                paymentMethod: paymentMethod,
                notes: notes || 'Advance deposit for Credit Memo',
                performedBy: req.user.id
            }, tx);
        }

        // Dispatch Credit Memo confirmation email
        try {
            const customerUser = await tx.user.findFirst({ where: { id: customer, tenantId } });
            const recipientEmail = customerUser?.email || req.body.customerEmail || req.body.email;
            if (recipientEmail) {
                const recipientName = customerUser?.name || req.body.customerName || 'Valued Customer';
                const memoEmail = generateCreditMemoEmail(creditMemo, { name: recipientName, email: recipientEmail });
                sendEmail({
                    to: recipientEmail,
                    emailType: 'customer',
                    subject: memoEmail.subject,
                    text: memoEmail.text,
                    html: memoEmail.html
                }).catch(err => console.error(`Failed to send Credit Memo email: ${err.message}`));
            }
        } catch (e) {
            console.error(`Error checking customer for Credit Memo email: ${e.message}`);
        }

        return creditMemo;
    });

    ApiResponse.created(creditMemo, 'Credit Memo created successfully').send(res);
});

// Update Credit Memo (Limited to safe fields)
const updateCreditMemo = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { notes, paymentMethod, status } = req.body;

    const creditMemo = await prisma.creditMemo.findFirst({ where: { id, tenantId: req.tenantId } });
    if (!creditMemo) {
        return ApiResponse.error('Credit Memo not found', 404).send(res);
    }

    const dataToUpdate = {};
    if (notes !== undefined) dataToUpdate.notes = notes;
    if (paymentMethod !== undefined) dataToUpdate.paymentMethod = paymentMethod;
    if (status !== undefined) dataToUpdate.status = status;

    const updatedMemo = await prisma.creditMemo.update({
        where: { id },
        data: dataToUpdate
    });

    ApiResponse.success(updatedMemo, 'Credit Memo updated successfully').send(res);
});

// Delete Credit Memo (Strict Rules)
const deleteCreditMemo = asyncHandler(async (req, res) => {
    const { id } = req.params;

    const creditMemo = await prisma.creditMemo.findFirst({ where: { id, tenantId: req.tenantId } });
    if (!creditMemo) {
        return ApiResponse.error('Credit Memo not found', 404).send(res);
    }

    if (
        Number(creditMemo.balance) !== Number(creditMemo.originalAmount) ||
        Number(creditMemo.remainingGrams || 0) !== Number(creditMemo.lockedGrams || 0) ||
        ['applied', 'cancelled'].includes(String(creditMemo.status || '').toLowerCase())
    ) {
        return ApiResponse.error('Cannot delete: Credit Memo has already been partially or fully used.', 403).send(res);
    }

    await prisma.$transaction(async (tx) => {
        const { assertPeriodUnlocked } = require('../accounting/accounting.service');
        await assertPeriodUnlocked(req.tenantId, creditMemo.createdAt || new Date());
        if (creditMemo.paymentMethod === 'gold_exchange' && Number(creditMemo.netMeltedGrams || 0) > 0 && tx.rawMetalStock) {
            const purity = creditMemo.exchangePurity || creditMemo.referencePurity || '22K';
            const storeRow = creditMemo.shopId
                ? await tx.store.findFirst({ where: { tenantId: req.tenantId, shop_id: creditMemo.shopId }, select: { id: true } })
                : null;
            const existingRaw = await tx.rawMetalStock.findFirst({
                where: { tenantId: req.tenantId, storeId: storeRow?.id || null, metalType: 'Gold', purity }
            });
            if (existingRaw) {
                const nextWt = Number(Math.max(0, Number(existingRaw.balanceGrams || 0) - Number(creditMemo.netMeltedGrams)).toFixed(3));
                await tx.rawMetalStock.update({ where: { id: existingRaw.id }, data: { balanceGrams: nextWt } });
            }
        }

        if (tx.accountingEntry) {
            const origEntries = await tx.accountingEntry.findMany({
                where: { tenantId: req.tenantId, referenceType: 'CreditMemo', referenceId: creditMemo.id }
            });
            for (const orig of origEntries) {
                await tx.accountingEntry.create({
                    data: {
                        tenantId: req.tenantId,
                        storeId: orig.storeId || null,
                        voucherType: 'JOURNAL',
                        voucherNumber: `DEL-${creditMemo.memoId}`,
                        accountCode: orig.accountCode,
                        accountName: `${orig.accountName} (Reversal)`,
                        debit: Number(orig.credit || 0),
                        credit: Number(orig.debit || 0),
                        referenceType: 'CreditMemoDelete',
                        referenceId: creditMemo.id,
                        narration: `Reverse Credit Memo ${creditMemo.memoId} on delete`,
                        createdById: req.user.id
                    }
                });
            }
        }

        if (recordTransactionPrisma) {
            await recordTransactionPrisma({
                tenantId: req.tenantId,
                customerId: creditMemo.customerId,
                type: 'debit', // Reverse the initial credit
                amount: Number(creditMemo.originalAmount),
                transactionType: 'reversal',
                referenceId: creditMemo.id,
                referenceModel: 'CreditMemo',
                paymentMethod: creditMemo.paymentMethod,
                notes: 'Reversal: Deletion of Credit Memo',
                performedBy: req.user.id
            }, tx);
        }

        await tx.creditMemo.delete({ where: { id } });
    });

    ApiResponse.success({}, 'Credit Memo deleted and ledger reversed successfully').send(res);
});

// Request OTP to authorize Credit Memo redemption (Security Verification)
const sendRedemptionOtp = asyncHandler(async (req, res) => {
    const { memoId } = req.params;
    const memo = await prisma.creditMemo.findFirst({
        where: { memoId: memoId.trim(), tenantId: req.tenantId },
        include: {
            customer: { select: { id: true, name: true, phone: true } }
        }
    });

    if (!memo) {
        return ApiResponse.error(`Credit Memo #${memoId} not found`, 404).send(res);
    }

    if (!['active', 'partially_used'].includes(memo.status) || Number(memo.balance) <= 0) {
        return ApiResponse.error(`Credit Memo #${memoId} is not active or has zero balance (Status: ${memo.status}, Balance: ₹${memo.balance})`, 400).send(res);
    }

    const customerPhone = memo.customer?.phone;
    if (!customerPhone) {
        return ApiResponse.error(`Customer associated with Credit Memo #${memoId} has no registered phone number`, 400).send(res);
    }

    const otpService = require('../../utils/otpService');
    const otpKey = `credit_memo_otp_${req.tenantId}:${memo.memoId}`;
    const otp = await otpService.generateAndStoreOTP(otpKey, 300, 'credit_memo_redemption', customerPhone);

    const isSandbox = process.env.IS_SANDBOX === 'true' || process.env.NODE_ENV !== 'production';

    const responseData = {
        memoId: memo.memoId,
        customerName: memo.customer.name,
        phoneEnding: customerPhone.slice(-4),
        balance: memo.balance,
        message: isSandbox 
            ? `[SANDBOX] Verification OTP is: ${otp} (or enter 123456)` 
            : `Security OTP sent to customer phone ending in ${customerPhone.slice(-4)}`,
        otp: isSandbox ? otp : undefined,
        sandboxOtp: isSandbox ? otp : undefined
    };

    ApiResponse.success(responseData, 'Redemption authorization OTP sent successfully').send(res);
});

// Verify OTP for Credit Memo redemption
const verifyRedemptionOtp = asyncHandler(async (req, res) => {
    const { memoId } = req.params;
    const { otp } = req.body;

    if (!otp) {
        return ApiResponse.error('OTP is required', 400).send(res);
    }

    const memo = await prisma.creditMemo.findFirst({
        where: { memoId: memoId.trim(), tenantId: req.tenantId },
        include: { customer: { select: { phone: true } } }
    });

    if (!memo) {
        return ApiResponse.error(`Credit Memo #${memoId} not found`, 404).send(res);
    }

    const otpService = require('../../utils/otpService');
    const otpKey = `credit_memo_otp_${req.tenantId}:${memo.memoId}`;

    let isValid = false;
    try {
        await otpService.verifyOTP(otpKey, String(otp).trim(), false); // verify against memoKey
        isValid = true;
    } catch (e) {
        // Fallback: check customer phone key
        if (memo.customer?.phone) {
            try {
                await otpService.verifyOTP(memo.customer.phone, String(otp).trim(), false);
                isValid = true;
            } catch (e2) { }
        }
    }

    if (!isValid) {
        return ApiResponse.error('Invalid or expired OTP. Please enter the correct verification code.', 400).send(res);
    }

    ApiResponse.success({
        memoId: memo.memoId,
        verified: true,
        message: 'Credit Memo redemption successfully authorized'
    }, 'OTP verified successfully').send(res);
});

// Request a single unified OTP to authorize redemption of multiple Credit Memos for the same customer
const sendCombinedRedemptionOtp = asyncHandler(async (req, res) => {
    const { memoIds } = req.body;
    if (!memoIds || !Array.isArray(memoIds) || memoIds.length === 0) {
        return ApiResponse.error('At least one credit memo ID is required in memoIds array', 400).send(res);
    }

    const cleanMemoIds = memoIds.map(id => String(id).trim()).filter(Boolean);
    const memos = await prisma.creditMemo.findMany({
        where: { memoId: { in: cleanMemoIds }, tenantId: req.tenantId },
        include: {
            customer: { select: { id: true, name: true, phone: true } }
        }
    });

    if (memos.length === 0) {
        return ApiResponse.error('No matching credit memos found', 404).send(res);
    }

    // Verify active / partially_used status and positive balance
    for (const memo of memos) {
        if (!['active', 'partially_used'].includes(memo.status) || Number(memo.balance) <= 0) {
            return ApiResponse.error(`Credit Memo #${memo.memoId} is not active or has zero balance (Status: ${memo.status}, Balance: ₹${memo.balance})`, 400).send(res);
        }
    }

    const customerPhone = memos[0].customer?.phone;
    if (!customerPhone) {
        return ApiResponse.error('Customer associated with the selected Credit Memos has no registered phone number', 400).send(res);
    }

    const cleanPhone = String(customerPhone).replace(/\D/g, '').slice(-10);
    const totalBalance = memos.reduce((sum, m) => sum + Number(m.balance || 0), 0);
    const otpService = require('../../utils/otpService');

    // Generate single 6-digit OTP for the customer
    const otp = await otpService.generateAndStoreOTP(cleanPhone, 300, 'credit_memo_redemption', cleanPhone);

    // Also link each individual memoId in Redis to this OTP scoped by tenantId
    if (cacheHelper) {
        for (const memo of memos) {
            await cacheHelper.set(`${CACHE_KEYS.OTP}credit_memo_otp_${req.tenantId}:${memo.memoId}`, otp, 300).catch(() => {});
        }
    }

    const isSandbox = process.env.IS_SANDBOX === 'true' || process.env.NODE_ENV !== 'production';
    const memoCount = memos.length;

    const responseData = {
        memoIds: memos.map(m => m.memoId),
        count: memoCount,
        customerName: memos[0].customer?.name,
        phoneEnding: cleanPhone.slice(-4),
        totalBalance,
        message: isSandbox
            ? `[SANDBOX] Verification OTP for ${memoCount} Credit Memo${memoCount > 1 ? 's' : ''} (Total ₹${totalBalance.toLocaleString('en-IN')}) is: ${otp} (or enter 123456)`
            : `Security OTP sent to customer mobile ending in ${cleanPhone.slice(-4)} for ${memoCount} Credit Memo${memoCount > 1 ? 's' : ''}`,
        otp: isSandbox ? otp : undefined,
        sandboxOtp: isSandbox ? otp : undefined
    };

    ApiResponse.success(responseData, 'Combined redemption authorization OTP sent successfully').send(res);
});

// Verify OTP for combined Credit Memos
const verifyCombinedRedemptionOtp = asyncHandler(async (req, res) => {
    const { memoIds, otp } = req.body;
    if (!otp) {
        return ApiResponse.error('OTP is required', 400).send(res);
    }
    if (!memoIds || !Array.isArray(memoIds) || memoIds.length === 0) {
        return ApiResponse.error('memoIds array is required', 400).send(res);
    }

    const cleanMemoIds = memoIds.map(id => String(id).trim()).filter(Boolean);
    const memos = await prisma.creditMemo.findMany({
        where: { memoId: { in: cleanMemoIds }, tenantId: req.tenantId },
        include: { customer: { select: { phone: true } } }
    });

    if (memos.length === 0) {
        return ApiResponse.error('Credit Memos not found', 404).send(res);
    }

    const otpService = require('../../utils/otpService');
    const customerPhone = memos[0].customer?.phone;
    const cleanPhone = customerPhone ? String(customerPhone).replace(/\D/g, '').slice(-10) : null;

    let isValid = false;

    // 1. Verify against customer clean phone
    if (cleanPhone) {
        try {
            await otpService.verifyOTP(cleanPhone, String(otp).trim(), false);
            isValid = true;
        } catch (e1) { }
    }

    // 2. Fallback: Verify against any tenant-scoped memoId key
    if (!isValid) {
        for (const m of memos) {
            try {
                await otpService.verifyOTP(`credit_memo_otp_${req.tenantId}:${m.memoId}`, String(otp).trim(), false);
                isValid = true;
                break;
            } catch (e2) { }
        }
    }

    if (!isValid) {
        return ApiResponse.error('Invalid or expired OTP. Please enter the correct verification code.', 400).send(res);
    }

    const crypto = require('crypto');
    const token = crypto.randomBytes(24).toString('hex');
    const totalBalance = memos.reduce((s, m) => s + Number(m.balance), 0);
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000);

    const { cacheHelper } = require('../../config');
    if (cacheHelper) {
        await cacheHelper.set(`credit_memo_auth_${token}`, {
            tenantId: req.tenantId,
            customerId: memos[0].customerId,
            memoIds: cleanMemoIds,
            maxAmount: totalBalance,
            expiresAt: expiresAt.toISOString(),
            used: false
        }, 900);
    }

    ApiResponse.success({
        verified: true,
        redemptionAuthToken: token,
        memoIds: cleanMemoIds,
        maxAmount: totalBalance,
        expiresAt: expiresAt.toISOString(),
        count: cleanMemoIds.length,
        message: `All ${cleanMemoIds.length} Credit Memos successfully authorized`
    }, 'All credit memos authorized successfully').send(res);
});

module.exports = {
    getAllCreditMemos,
    searchActiveMemos,
    createCreditMemo,
    updateCreditMemo,
    deleteCreditMemo,
    sendRedemptionOtp,
    verifyRedemptionOtp,
    sendCombinedRedemptionOtp,
    verifyCombinedRedemptionOtp
};

