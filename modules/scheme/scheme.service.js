const prisma = require('../../config/prisma');
const { validateAndCheckDuplicateUtr } = require('../../utils/utrValidator');
const { generateSchemeNumber } = require('../../utils/invoiceNumberGenerator');
const { nextBranchDocumentNumber, buildBusinessSnapshot } = require('../../utils/businessSnapshot');
const { hashPassword } = require('../../utils/hash');
const { cacheHelper } = require('../../config');
const crypto = require('crypto');
const ApiError = require('../../utils/ApiError');
const { createRazorpayOrder, fetchPayment } = require('../../config/razorpay');
const { sendEmail } = require('../../jobs/email.job');
const { generateSchemePassbookPdf } = require('../../utils/schemePdfGenerator');
const { generateSchemeEnrollmentEmail, generateSchemeInstallmentEmail } = require('../../utils/schemeEmailTemplates');
const logger = require('../../utils/logger');

/**
 * Resolve tenant-authorized management approver(s) for dual-OTP scheme closure/redemption.
 */
const resolveAuthorizedManagementApprovers = async (tenantId, storeId = null, preferredUserId = null) => {
    const memberships = await prisma.tenantMembership.findMany({
        where: {
            tenantId,
            isActive: true,
            terminatedAt: null,
            OR: [
                { canApproveManagementOtp: true },
                { roleCode: { in: ['business_owner', 'tenant_admin', 'admin', 'branch_manager', 'store_manager'] } }
            ]
        },
        include: {
            user: { select: { id: true, name: true, phone: true, email: true, isActive: true } }
        },
        orderBy: [{ canApproveManagementOtp: 'desc' }, { createdAt: 'asc' }]
    });

    const eligible = memberships
        .filter((m) => m.user && m.user.isActive && m.user.phone)
        .filter((m) => !storeId || m.canAccessAllBranches || m.primaryBranchId === storeId || (m.authorizedBranchIds || []).includes(storeId));

    if (eligible.length === 0) {
        throw ApiError.forbidden('No authorized management approver is configured for this shop/branch.');
    }

    if (preferredUserId) {
        const chosen = eligible.find((m) => m.user.id === preferredUserId);
        if (!chosen) {
            throw ApiError.forbidden('Selected user is not authorized to approve scheme management OTPs.');
        }
        return { primary: chosen.user, allPhones: eligible.map((m) => m.user.phone) };
    }

    return { primary: eligible[0].user, allPhones: eligible.map((m) => m.user.phone) };
};

const dispatchSchemeEnrollmentEmail = async (parsedScheme, customer, firstInstallment = null) => {
    try {
        const targetEmail = customer?.email || parsedScheme.customer?.email;
        if (!targetEmail) return;

        let store = null;
        if (parsedScheme.storeId) {
            store = await prisma.store.findFirst({
                where: { id: parsedScheme.storeId, tenantId: parsedScheme.tenantId },
                include: { invoiceSettings: true }
            }).catch(() => null);
        } else if (parsedScheme.shopId && parsedScheme.shopId !== 'ONLINE') {
            store = await prisma.store.findFirst({
                where: { shop_id: parsedScheme.shopId, tenantId: parsedScheme.tenantId },
                include: { invoiceSettings: true }
            }).catch(() => null);
        }

        const snapshot = parsedScheme.businessSnapshot || store || {};
        const pdfBuffer = await generateSchemePassbookPdf(parsedScheme, snapshot);
        const emailContent = generateSchemeEnrollmentEmail(parsedScheme, customer, firstInstallment, snapshot);
        const brandSlug = (snapshot.businessName || 'SAKK_JEWEL_ERP').replace(/[^a-z0-9]/gi, '_');

        await sendEmail({
            to: targetEmail,
            emailType: 'customer',
            subject: emailContent.subject,
            text: emailContent.text,
            html: emailContent.html,
            attachments: [
                {
                    filename: `${brandSlug}_Passbook_${parsedScheme.schemeId || 'SCH'}.pdf`,
                    content: pdfBuffer,
                    contentType: 'application/pdf'
                }
            ]
        });
        logger.info(`[Scheme] Enrollment certificate email dispatched to ${targetEmail}`);
    } catch (err) {
        logger.error(`[Scheme] Failed to dispatch enrollment email to ${customer?.email}: ${err.message}`);
    }
};

const dispatchSchemeInstallmentEmail = async (parsedScheme, installment, customer) => {
    try {
        const targetEmail = customer?.email || parsedScheme.customer?.email;
        if (!targetEmail) return;

        let store = null;
        if (parsedScheme.storeId) {
            store = await prisma.store.findFirst({
                where: { id: parsedScheme.storeId, tenantId: parsedScheme.tenantId },
                include: { invoiceSettings: true }
            }).catch(() => null);
        } else if (parsedScheme.shopId && parsedScheme.shopId !== 'ONLINE') {
            store = await prisma.store.findFirst({
                where: { shop_id: parsedScheme.shopId, tenantId: parsedScheme.tenantId },
                include: { invoiceSettings: true }
            }).catch(() => null);
        }

        const snapshot = parsedScheme.businessSnapshot || store || {};
        const pdfBuffer = await generateSchemePassbookPdf(parsedScheme, snapshot);
        const emailContent = generateSchemeInstallmentEmail(parsedScheme, installment, customer, snapshot);
        const brandSlug = (snapshot.businessName || 'SAKK_JEWEL_ERP').replace(/[^a-z0-9]/gi, '_');

        await sendEmail({
            to: targetEmail,
            emailType: 'customer',
            subject: emailContent.subject,
            text: emailContent.text,
            html: emailContent.html,
            attachments: [
                {
                    filename: `${brandSlug}_Passbook_${parsedScheme.schemeId || 'SCH'}.pdf`,
                    content: pdfBuffer,
                    contentType: 'application/pdf'
                }
            ]
        });
        logger.info(`[Scheme] Installment receipt email dispatched to ${targetEmail}`);
    } catch (err) {
        logger.error(`[Scheme] Failed to dispatch installment email: ${err.message}`);
    }
};

const parseSchemeDetails = (scheme) => {
    if (!scheme) return null;
    let metadata = {};
    try {
        if (scheme.notes && scheme.notes.trim().startsWith('{')) {
            metadata = JSON.parse(scheme.notes);
        }
    } catch (e) {
        metadata = {};
    }

    const minMonthlyInstallment = metadata.minMonthlyInstallment != null
        ? Number(metadata.minMonthlyInstallment)
        : Number(scheme.monthlyInstallment);

    let applicablePurities = metadata.applicablePurities;
    if (!applicablePurities) {
        applicablePurities = scheme.purity ? [scheme.purity] : ['22K', '18K', '14K'];
    } else if (typeof applicablePurities === 'string') {
        applicablePurities = applicablePurities.split(',').map(p => p.trim());
    }

    const accumulatedGrams = Number(Number(scheme.accumulatedGrams || 0).toFixed(4));
    const redeemedGrams = Number(Number(scheme.redeemedGrams || 0).toFixed(4));
    const remainingGrams = Number(Math.max(0, accumulatedGrams - redeemedGrams).toFixed(4));
    const totalPaid = Number(scheme.totalPaid || 0);
    const monthlyInstallment = Number(scheme.monthlyInstallment || 1);
    const totalMonths = Number(scheme.totalMonths || 11);

    // Dynamic month calculation based on totalPaid: accounts for bulk advance payments (e.g. 5 months paid at once)
    const monthsPaid = Math.min(
        totalMonths,
        Math.floor(totalPaid / (monthlyInstallment > 0 ? monthlyInstallment : 1))
    );
    const remainingMonths = Math.max(0, totalMonths - monthsPaid);

    // Weighted average purchase rate from ledger lots: Total Paid / Total Accumulated Grams
    const weightedAverageRate = accumulatedGrams > 0
        ? Number((totalPaid / accumulatedGrams).toFixed(2))
        : 0;

    const kycType = (metadata.panNumber || scheme.customer?.panNumber) && metadata.aadhaarNumber
        ? 'PAN & AADHAAR'
        : ((metadata.panNumber || scheme.customer?.panNumber) ? 'PAN' : (metadata.aadhaarNumber ? 'AADHAAR' : 'KYC_VERIFIED'));

    // Format installments with 4-decimal precision for gramsCredited and calculate months covered by each receipt
    const installments = (scheme.installments || []).map(inst => {
        const instAmount = Number(inst.amount || 0);
        const monthsCovered = monthlyInstallment > 0 ? Math.round(instAmount / monthlyInstallment) : 1;
        const rawDate = inst.date || inst.paymentDate || inst.paidAt || inst.createdAt;
        const staffName = inst.collectedByName
            || inst.collectedBy?.name
            || (inst.notes && inst.notes.match(/Collected by ([^)]+)/)?.[1])
            || null;
        return {
            ...inst,
            amount: instAmount,
            date: rawDate,
            paidAt: rawDate,
            paymentDate: rawDate,
            createdAt: inst.createdAt || rawDate,
            method: inst.method || inst.paymentMode || inst.paymentMethod || 'cash',
            paymentMode: inst.method || inst.paymentMode || inst.paymentMethod || 'cash',
            paymentMethod: inst.method || inst.paymentMode || inst.paymentMethod || 'cash',
            monthsCovered: monthsCovered > 0 ? monthsCovered : 1,
            gramsCredited: inst.gramsCredited != null ? Number(Number(inst.gramsCredited).toFixed(4)) : null,
            goldRateApplied: inst.goldRateApplied != null ? Number(Number(inst.goldRateApplied).toFixed(2)) : null,
            collectedByName: staffName,
            salesExecutive: staffName,
            staffName: staffName
        };
    });

    const maxInstallmentsPerTransaction = 5;
    const maxInstallmentsOneTime = Math.min(maxInstallmentsPerTransaction, remainingMonths);
    const maxPayableOneTime = maxInstallmentsOneTime * monthlyInstallment;
    const remainingPayable = remainingMonths * monthlyInstallment;

    return {
        ...scheme,
        accumulatedGrams,
        redeemedGrams,
        remainingGrams,
        totalPaid,
        monthsPaid,
        paidInstallmentsCount: monthsPaid,
        remainingMonths,
        remainingPayable,
        maxInstallmentsPerTransaction,
        maxInstallmentsOneTime,
        maxPayableOneTime,
        weightedAverageRate,
        installments,
        minMonthlyInstallment,
        applicablePurities,
        applicablePuritiesText: Array.isArray(applicablePurities) ? applicablePurities.join(', ') : String(applicablePurities),
        kycType,
        hasBankDetails: Boolean(metadata.bankAccount),
        metadata
    };
};

const getPurityAliases = (purity) => {
    if (!purity) return [];
    const p = String(purity).trim().toUpperCase();
    if (p === '22K' || p === '916' || p === '22KT') return ['22K', '916', '22KT'];
    if (p === '18K' || p === '750' || p === '18KT') return ['18K', '750', '18KT'];
    if (p === '14K' || p === '585' || p === '14KT') return ['14K', '585', '14KT'];
    if (p === '24K' || p === '999' || p === '24KT') return ['24K', '999', '24KT'];
    return [p];
};

const enrollCustomer = async (data) => {
    const tenantId = data.tenantId;
    if (!tenantId) throw ApiError.forbidden('Tenant context is required for scheme enrollment');

    let store = null;
    let storeSchemeSettings = {};
    try {
        if (data.storeId) {
            store = await prisma.store.findFirst({
                where: { id: data.storeId, tenantId },
                include: { invoiceSettings: true }
            });
        }
        if (!store && data.shop_id && data.shop_id !== 'ONLINE') {
            store = await prisma.store.findFirst({
                where: { shop_id: data.shop_id, tenantId },
                include: { invoiceSettings: true }
            });
        }
        if (!store) {
            store = await prisma.store.findFirst({
                where: { tenantId },
                orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
                include: { invoiceSettings: true }
            });
        }
        if (store && store.metadata && typeof store.metadata === 'object') {
            storeSchemeSettings = store.metadata.schemeSettings || {};
        }
    } catch (e) { }

    const resolvedStoreId = store?.id || null;
    const resolvedShopCode = store?.shop_id || data.shop_id || 'ONLINE';

    // Dynamic tenure entered by admin/superadmin (default 11 months)
    const totalMonths = data.totalMonths
        ? Number(data.totalMonths)
        : (storeSchemeSettings.totalMonths || 11);

    // Dynamic Minimum monthly installment entered by admin/superadmin
    // Priority: enrollment-specific override > store setting > fallback 1000
    const storeMinInstallment = storeSchemeSettings.minMonthlyInstallment || 1000;
    const minMonthlyInstallment = Number(
        data.minMonthlyInstallment || data.minInstallment || storeMinInstallment
    );
    const monthlyInstallment = Number(data.monthlyInstallment);

    if (!monthlyInstallment || monthlyInstallment <= 0) {
        throw new Error('Valid monthly installment amount is required.');
    }
    if (monthlyInstallment < minMonthlyInstallment) {
        throw new Error(`Monthly installment cannot be less than the minimum installment of ₹${minMonthlyInstallment.toLocaleString('en-IN')} configured by Admin.`);
    }

    // 1. Resolve Customer strictly within tenantId
    let customer = null;
    if (data.customerId && data.customerId !== 'new') {
        customer = await prisma.user.findFirst({
            where: { id: data.customerId, tenantId }
        });
    }

    if (!customer && data.customerPhone) {
        const cleanPhone = String(data.customerPhone).trim().replace(/\D/g, '');
        if (cleanPhone) {
            customer = await prisma.user.findFirst({
                where: { tenantId, phone: cleanPhone }
            });

            if (!customer) {
                const randomPassword = crypto.randomBytes(12).toString('hex');
                const hashedPassword = await hashPassword(randomPassword);
                customer = await prisma.user.create({
                    data: {
                        tenantId,
                        homeBranchId: resolvedStoreId,
                        name: data.customerName?.trim() || 'Walk-in Customer',
                        phone: cleanPhone,
                        email: data.customerEmail?.trim() || null,
                        password: hashedPassword,
                        panNumber: data.panNumber?.trim().toUpperCase() || null,
                        role: 'user',
                        ...(data.address ? {
                            addresses: {
                                create: [{
                                    name: data.customerName?.trim() || 'Walk-in Customer',
                                    phone: cleanPhone,
                                    addressLine1: typeof data.address === 'string'
                                        ? (data.address || 'Showroom Walk-in')
                                        : (data.address.addressLine1 || data.address.street || 'Showroom Walk-in'),
                                    addressLine2: (typeof data.address === 'object' ? data.address.addressLine2 : null) || null,
                                    city: (typeof data.address === 'object' ? data.address.city : '') || store?.city || '',
                                    state: (typeof data.address === 'object' ? data.address.state : '') || store?.state || '',
                                    pincode: (typeof data.address === 'object' ? data.address.pincode : '') || store?.pincode || '',
                                    country: 'India',
                                    type: 'home',
                                    isDefault: true
                                }]
                            }
                        } : {})
                    }
                });
            } else {
                // Update customer profile with any newly provided info
                const updateData = {};
                if ((!customer.name || customer.name === 'Walk-in Customer') && data.customerName?.trim()) {
                    updateData.name = data.customerName.trim();
                }
                if (!customer.panNumber && data.panNumber?.trim()) {
                    updateData.panNumber = data.panNumber.trim().toUpperCase();
                }
                if (!customer.email && data.customerEmail?.trim()) {
                    updateData.email = data.customerEmail.trim();
                }
                if (Object.keys(updateData).length > 0) {
                    customer = await prisma.user.update({
                        where: { id: customer.id },
                        data: updateData
                    });
                }
            }
        }
    }

    if (!customer) throw new Error('Customer information (valid Customer ID or Phone & Name) is required.');

    if (data.isFirm || (customer.gstNumber && data.enrollmentType === 'FIRM')) {
        throw new Error('Scheme enrollment is permitted only in an individual name. Enrollment in a firm name is strictly prohibited.');
    }

    // KYC check: PAN OR Aadhaar - ANY ONE is needed
    const panNumber = (data.panNumber || customer.panNumber || '').trim();
    const aadhaarNumber = (data.aadhaarNumber || '').trim();

    if (!panNumber && !aadhaarNumber && !data.aadhaarVerified) {
        throw new Error('KYC Requirement: Either PAN Card or Aadhaar Card is required for scheme enrollment (any one is mandatory).');
    }

    // Dynamic Applicable Purity entered by admin/superadmin (e.g. 22K, 18K, 14K, 24K, 20K, 916)
    // Priority: enrollment-specific > store setting > default
    const storeApplicablePurities = storeSchemeSettings.applicablePurities || ['22K', '18K', '14K'];
    const schemeType = data.schemeType || 'GOLD';
    let purity = data.purity || null;
    let applicablePurities = data.applicablePurities
        ? (typeof data.applicablePurities === 'string'
            ? data.applicablePurities.split(',').map(p => p.trim()).filter(Boolean)
            : data.applicablePurities)
        : storeApplicablePurities;

    if (schemeType === 'GOLD' && !purity && applicablePurities.length > 0) {
        purity = applicablePurities[0];
    }

    // Bonus percentage from store settings
    const bonusPercentage = data.bonusPercentage != null
        ? Number(data.bonusPercentage)
        : (storeSchemeSettings.bonusPercentage != null ? Number(storeSchemeSettings.bonusPercentage) : 100);

    // Update PAN on customer profile if supplied and not already present
    if (panNumber && !customer.panNumber) {
        await prisma.user.update({
            where: { id: customer.id },
            data: { panNumber }
        });
    }

    const maturityDate = new Date();
    maturityDate.setMonth(maturityDate.getMonth() + totalMonths);

    const effectiveStoreId = await require('../../utils/businessSnapshot').resolveBranchIdForTenant({
        tenantId,
        storeId: resolvedStoreId
    });
    const businessSnapshot = await buildBusinessSnapshot({ tenantId, storeId: effectiveStoreId });

    // Auto-generate per-tenant/per-branch sequential Scheme Number
    const schemeId = effectiveStoreId
        ? await nextBranchDocumentNumber({
            tenantId,
            storeId: effectiveStoreId,
            docType: 'SCHEME',
            prefix: `${businessSnapshot?.invoicePrefix || resolvedShopCode}-SCH`,
            padLength: 4
        })
        : await generateSchemeNumber(prisma, tenantId);

    // Bank and Nominee details
    const metadata = {
        minMonthlyInstallment: minMonthlyInstallment || monthlyInstallment,
        applicablePurities,
        purity,
        aadhaarNumber: aadhaarNumber || null,
        panNumber: panNumber || null,
        kycProvided: panNumber ? 'PAN' : 'AADHAAR',
        bankAccount: data.bankAccount || null,
        ifscCode: data.ifscCode || null,
        bankName: data.bankName || null,
        paymentGateway: data.paymentMethod === 'razorpay' ? 'RAZORPAY' : (data.paymentGateway || 'ONLINE_OR_CASH'),
        enrolledAs: 'INDIVIDUAL',
        agreedTerms: true,
        enrolledByRole: data.enrolledByRole || 'staff',
        enrolledByName: data.performedByName || data.enrolledByName || null,
        nominee: {
            name: data.nomineeName?.trim() || null,
            relation: data.nomineeRelation?.trim() || null,
            phone: data.nomineePhone?.trim() || null
        }
    };

    const scheme = await prisma.scheme.create({
        data: {
            tenantId,
            storeId: effectiveStoreId,
            schemeId,
            shopId: resolvedShopCode,
            customerId: customer.id,
            schemeType,
            purity,
            monthlyInstallment,
            totalMonths,
            bonusPercentage: bonusPercentage,
            maturityDate,
            status: 'active',
            businessSnapshot,
            notes: JSON.stringify({ notes: data.notes || '', ...metadata })
        }
    });

    // Create Immutable Audit Log
    await prisma.schemeActivityLog.create({
        data: {
            schemeId: scheme.id,
            action: 'ENROLLMENT',
            description: `Enrolled in ${schemeType} Scheme (${purity || 'N/A'}) for ${totalMonths} months. Min EMI: ₹${minMonthlyInstallment}. Applicable Purities: ${applicablePurities.join(', ')}. KYC: ${metadata.kycProvided}.${data.performedByName ? ` Enrolled by ${data.performedByName}.` : ''}`,
            details: {
                monthlyInstallment,
                minMonthlyInstallment,
                purity,
                applicablePurities,
                bonusPercentage: scheme.bonusPercentage,
                kyc: {
                    pan: panNumber ? `****${panNumber.slice(-4)}` : null,
                    aadhaar: aadhaarNumber ? `****${aadhaarNumber.slice(-4)}` : null
                },
                nominee: metadata.nominee,
                metadata
            },
            performedById: data.performedBy
        }
    });

    // Optional 1st installment payment right at enrollment
    if (data.payFirstInstallment || data.firstInstallment) {
        const payAmount = Number(data.firstInstallmentAmount || monthlyInstallment);
        const payMethod = data.paymentMethod || data.method || 'cash';
        const transId = data.transactionId || null;

        const recordedResult = await recordInstallment(
            scheme.id,
            {
                tenantId,
                storeId: resolvedStoreId,
                shop_id: resolvedShopCode,
                amount: payAmount,
                method: payMethod,
                transactionId: transId,
                notes: 'First installment collected at showroom enrollment'
            },
            data.performedBy || customer.id,
            data.enrolledByRole || 'staff'
        );

        // Also dispatch enrollment certificate with 1st payment acknowledgement
        const firstInst = recordedResult.installments?.find(i => i.transactionId === transId) || recordedResult.installments?.[0];
        dispatchSchemeEnrollmentEmail(recordedResult, customer, firstInst).catch(err => {
            logger.error(`Error in dispatchSchemeEnrollmentEmail: ${err.message}`);
        });

        return recordedResult;
    }

    const fullScheme = await prisma.scheme.findUnique({
        where: { id: scheme.id },
        include: {
            customer: { select: { id: true, name: true, phone: true, email: true, panNumber: true } },
            installments: {
                orderBy: { createdAt: 'desc' },
                include: { collectedBy: { select: { id: true, name: true, role: true, email: true } } }
            },
            activityLogs: { orderBy: { createdAt: 'desc' }, take: 5 }
        }
    });

    const parsedScheme = parseSchemeDetails(fullScheme);
    dispatchSchemeEnrollmentEmail(parsedScheme, customer, null).catch(err => {
        logger.error(`Error in dispatchSchemeEnrollmentEmail: ${err.message}`);
    });

    return parsedScheme;
};

const recordInstallment = async (schemeId, paymentData, performedBy, userRole = 'staff') => {
    return await prisma.$transaction(async (tx) => {
        const scheme = await tx.scheme.findFirst({
            where: {
                id: schemeId,
                ...(paymentData.tenantId ? { tenantId: paymentData.tenantId } : {})
            },
            include: { installments: true }
        });

        if (!scheme) throw new Error('Scheme not found');
        if (scheme.status !== 'active') throw new Error(`Cannot pay installment for scheme in ${scheme.status} status`);

        const tenantId = paymentData.tenantId || scheme.tenantId;
        const { assertPeriodUnlocked } = require('../accounting/accounting.service');
        await assertPeriodUnlocked(tenantId, new Date());
        const idempotencyKey = paymentData.idempotencyKey || (paymentData.method === 'razorpay' && paymentData.transactionId ? `rzp_${paymentData.transactionId}` : null);
        if (idempotencyKey) {
            const existing = await tx.schemeInstallment.findFirst({
                where: { tenantId, idempotencyKey }
            });
            if (existing) {
                return await getSchemeById(scheme.id, tenantId);
            }
        }

        const isStaff = ['super_admin', 'business_owner', 'tenant_admin', 'admin', 'branch_manager', 'store_manager', 'sales_staff', 'sales_executive', 'cashier', 'accountant', 'accounts_finance', 'staff'].includes(userRole);
        if (!isStaff && scheme.customerId !== performedBy) {
            throw new Error('Unauthorized: You can only deposit installments for your own savings scheme.');
        }

        // Security check: Customers must pay online through verified Razorpay checkout, not direct staff recording
        if (!isStaff) {
            throw new Error('Customers must complete online installment payments through Razorpay checkout. Direct recording is restricted to showroom staff.');
        }

        const amount = Number(paymentData.amount);
        const monthlyInstallment = Number(scheme.monthlyInstallment);
        const totalMonths = scheme.totalMonths || 11;
        const maxTotalPayable = monthlyInstallment * totalMonths;
        const currentPaid = Number(scheme.totalPaid || 0);

        if (isNaN(amount) || amount <= 0) {
            throw new Error('A valid positive installment amount is required.');
        }

        // Must be an exact multiple of the monthly installment
        if (amount < monthlyInstallment || (Math.round(amount * 100) % Math.round(monthlyInstallment * 100) !== 0)) {
            throw new Error(`Installment amount must be an exact multiple of the monthly installment (₹${monthlyInstallment.toLocaleString('en-IN')}).`);
        }

        // Rule 4: Maximum 5 installments can be paid in a single transaction
        const maxAllowedInSingleTx = monthlyInstallment * 5;
        if (amount > maxAllowedInSingleTx) {
            throw new Error(`A maximum of 5 installments (₹${maxAllowedInSingleTx.toLocaleString('en-IN')}) can be paid in a single transaction.`);
        }

        // Rule: Cannot overpay beyond total tenure amount
        if (currentPaid + amount > maxTotalPayable) {
            const remainingPayable = maxTotalPayable - currentPaid;
            throw new Error(`Payment of ₹${amount.toLocaleString('en-IN')} exceeds the remaining balance for this scheme. Max remaining payable: ₹${remainingPayable.toLocaleString('en-IN')}.`);
        }

        // NEFT / RTGS / Bank Transfer: Mandatory UTR number and duplicate checking
        if (['neft', 'rtgs', 'bank_transfer', 'neft_rtgs'].includes(paymentData.method)) {
            const rawUtr = paymentData.transactionId || paymentData.utrNumber;
            const cleanUtr = await validateAndCheckDuplicateUtr(tx, rawUtr, paymentData.method.toUpperCase(), scheme.tenantId);
            paymentData.transactionId = cleanUtr;
        }

        // Rule 15: Maximum cash payment accepted under the scheme is ₹1,99,900
        if (paymentData.method === 'cash') {
            if (amount > 199900) {
                throw new Error('The maximum cash payment accepted under the scheme is ₹1,99,900 as per applicable legal limits.');
            }

            // Calculate total cash already paid in this scheme
            const currentCashPaid = scheme.installments
                .filter(i => i.method === 'cash')
                .reduce((sum, i) => sum + Number(i.amount), 0);

            if (currentCashPaid + amount > 199900) {
                throw new Error(`Cumulative cash payments cannot exceed ₹1,99,900 under the scheme. Currently paid: ₹${currentCashPaid.toLocaleString('en-IN')}.`);
            }
        }

        // Rule 2: Monthly installments are scheduled between the 1st and 10th of every month.
        const currentDay = new Date().getDate();
        const isWithinWindow = currentDay >= 1 && currentDay <= 10;

        let goldRateApplied = null;
        let gramsCredited = null;

        // Rule 6 & 8: Frozen gold rate at time of each installment payment for 22K/18K/14K
        // Strictly uses dedicated Scheme Gold Rate table (tx.schemeGoldRate) with fallback to goldRate
        if (scheme.schemeType === 'GOLD' && scheme.purity) {
            const aliases = getPurityAliases(scheme.purity);
            let rateRecord = await tx.schemeGoldRate.findFirst({
                where: {
                    tenantId,
                    metal: { equals: 'gold', mode: 'insensitive' },
                    purity: { in: aliases, mode: 'insensitive' }
                },
                orderBy: [{ effectiveDate: 'desc' }, { createdAt: 'desc' }]
            });

            if (!rateRecord || Number(rateRecord.ratePerGram) <= 0) {
                rateRecord = await tx.goldRate.findFirst({
                    where: {
                        tenantId,
                        metal: { equals: 'gold', mode: 'insensitive' },
                        purity: { in: aliases, mode: 'insensitive' }
                    },
                    orderBy: [{ effectiveDate: 'desc' }, { createdAt: 'desc' }]
                });
            }

            if (!rateRecord || Number(rateRecord.ratePerGram) <= 0) {
                throw new Error(`Live gold rate not set for ${scheme.purity}. Please configure gold rates in Gold Rate settings.`);
            }

            goldRateApplied = Number(Number(rateRecord.ratePerGram).toFixed(2));
            gramsCredited = Number((amount / goldRateApplied).toFixed(4));
        }

        const staffName = paymentData.collectedByName || (isStaff ? 'Store Executive' : null);
        const staffNote = staffName ? ` (Collected by ${staffName})` : '';

        const newInstallment = await tx.schemeInstallment.create({
            data: {
                tenantId,
                schemeId: scheme.id,
                amount,
                goldRateApplied,
                gramsCredited,
                method: paymentData.method,
                transactionId: paymentData.transactionId,
                idempotencyKey,
                notes: paymentData.notes ? `${paymentData.notes}${staffNote}` : `${isWithinWindow ? 'Paid on schedule (1-10 window)' : 'Installment payment'}${staffNote}`,
                collectedById: performedBy
            }
        });

        const newTotalPaid = Number(scheme.totalPaid) + amount;
        const monthsPaidCovered = Math.round(newTotalPaid / monthlyInstallment);

        let newStatus = scheme.status;
        if (monthsPaidCovered >= totalMonths || newTotalPaid >= maxTotalPayable) {
            newStatus = 'matured';
        }

        const newAccumulatedGrams = scheme.schemeType === 'GOLD'
            ? Number((Number(scheme.accumulatedGrams) + (gramsCredited || 0)).toFixed(4))
            : 0;

        const updatedScheme = await tx.scheme.update({
            where: { id: scheme.id },
            data: {
                totalPaid: newTotalPaid,
                accumulatedGrams: newAccumulatedGrams,
                status: newStatus
            }
        });

        // Add Immutable Audit Log for Payment
        await tx.schemeActivityLog.create({
            data: {
                schemeId: scheme.id,
                action: 'INSTALLMENT',
                description: `Paid ₹${amount.toLocaleString('en-IN')} covering ${monthsPaidCovered}/${totalMonths} months via ${paymentData.method.toUpperCase()}.${staffName ? ` Collected by ${staffName}.` : ''} Rate frozen at ₹${goldRateApplied || 'N/A'}/g.`,
                details: {
                    amount,
                    method: paymentData.method,
                    transactionId: paymentData.transactionId,
                    goldRateApplied,
                    gramsCredited,
                    newAccumulatedGrams,
                    monthsPaidCovered,
                    paymentWindowDay: currentDay,
                    isLateWithGrace: !isWithinWindow,
                    collectedByName: staffName,
                    collectedBy: performedBy
                },
                performedById: performedBy
            }
        });

        // Update Cashbook for the physical store if payment is in-store
        const activeShopId = paymentData.shop_id || (scheme.shopId && scheme.shopId !== 'ONLINE' ? scheme.shopId : null);
        if (isStaff && activeShopId && activeShopId !== 'ONLINE' && ['cash', 'upi', 'card', 'bank_transfer', 'neft_rtgs', 'neft', 'rtgs'].includes(paymentData.method)) {
            const cashbookService = require('../accounting/cashbook.service');
            if (cashbookService.updateCashbookOnEventPrisma) {
                try {
                    await cashbookService.updateCashbookOnEventPrisma(
                        activeShopId,
                        amount,
                        paymentData.method,
                        'sale',
                        tx
                    );
                } catch (cashErr) {
                    logger.warn(`Cashbook update skipped for ${activeShopId}: ${cashErr.message}`);
                }
            }
        }

        // Double-entry accounting: Scheme installment increases Cash/Bank & Customer Advance Liability
        if (amount > 0 && tx.accountingEntry) {
            const isCashPay = String(paymentData.method || '').toLowerCase() === 'cash';
            await tx.accountingEntry.createMany({
                data: [
                    {
                        tenantId: scheme.tenantId,
                        storeId: scheme.storeId || null,
                        voucherType: 'RECEIPT',
                        voucherNumber: scheme.schemeId,
                        accountCode: isCashPay ? '1001_CASH' : '1002_BANK',
                        accountName: isCashPay ? 'Branch Cash in Hand' : 'Branch Bank / Card / UPI',
                        debit: Number(amount),
                        credit: 0,
                        referenceType: 'Scheme',
                        referenceId: scheme.id,
                        narration: `Scheme ${scheme.schemeId} installment (${paymentData.method})`,
                        createdById: performedBy || null
                    },
                    {
                        tenantId: scheme.tenantId,
                        storeId: scheme.storeId || null,
                        voucherType: 'RECEIPT',
                        voucherNumber: scheme.schemeId,
                        accountCode: '2100_CUSTOMER_ADVANCE',
                        accountName: 'Customer Gold Scheme Liability',
                        debit: 0,
                        credit: Number(amount),
                        referenceType: 'Scheme',
                        referenceId: scheme.id,
                        narration: `Scheme ${scheme.schemeId} advance liability`,
                        createdById: performedBy || null
                    }
                ]
            });
        }

        const fullUpdatedScheme = await tx.scheme.findUnique({
            where: { id: scheme.id },
            include: {
                customer: { select: { id: true, name: true, phone: true, email: true, panNumber: true } },
                installments: {
                    orderBy: { createdAt: 'desc' },
                    include: { collectedBy: { select: { id: true, name: true, role: true, email: true } } }
                },
                activityLogs: { orderBy: { createdAt: 'desc' }, take: 10 }
            }
        });

        const parsedScheme = parseSchemeDetails(fullUpdatedScheme);

        // Dispatch updated installment receipt email with updated passbook PDF in background
        dispatchSchemeInstallmentEmail(parsedScheme, newInstallment, fullUpdatedScheme.customer).catch(err => {
            logger.error(`Error in dispatchSchemeInstallmentEmail: ${err.message}`);
        });

        return parsedScheme;
    }, {
        maxWait: 15000,
        timeout: 30000
    });
};

const getStoreSchemes = async (shopId, filter = {}, tenantId = null) => {
    const { shop_id, page, limit, search, status, allStores, ...cleanFilter } = filter;

    const isGlobalLookup = Boolean(
        cleanFilter.customerId ||
        (search && String(search).trim()) ||
        allStores === 'true' ||
        allStores === true
    );
    const effectiveShopId = isGlobalLookup || shopId === 'all' || !shopId ? undefined : shopId;

    const where = {
        ...(tenantId ? { tenantId } : {}),
        ...(effectiveShopId ? { shopId: effectiveShopId } : {}),
        ...(status && status !== 'all' ? { status } : {}),
        ...cleanFilter
    };

    if (search && String(search).trim()) {
        const term = String(search).trim();
        where.OR = [
            { schemeId: { contains: term, mode: 'insensitive' } },
            { customer: { name: { contains: term, mode: 'insensitive' } } },
            { customer: { phone: { contains: term, mode: 'insensitive' } } }
        ];
    }

    const schemes = await prisma.scheme.findMany({
        where,
        include: {
            customer: { select: { id: true, name: true, phone: true, email: true, panNumber: true } },
            installments: {
                orderBy: { createdAt: 'desc' },
                include: { collectedBy: { select: { id: true, name: true, role: true, email: true } } }
            }
        },
        orderBy: { createdAt: 'desc' }
    });

    return schemes.map(parseSchemeDetails);
};

const getUserSchemeStatements = async (customerId, tenantId = null) => {
    const schemes = await prisma.scheme.findMany({
        where: { customerId, ...(tenantId ? { tenantId } : {}) },
        include: {
            activityLogs: {
                orderBy: { createdAt: 'desc' },
                include: { performedBy: { select: { name: true } } }
            },
            installments: {
                orderBy: { createdAt: 'desc' },
                include: { collectedBy: { select: { id: true, name: true, role: true, email: true } } }
            }
        },
        orderBy: { createdAt: 'desc' }
    });

    return schemes.map(parseSchemeDetails);
};

const getSchemeById = async (schemeId, tenantId = null) => {
    const scheme = await prisma.scheme.findFirst({
        where: { id: schemeId, ...(tenantId ? { tenantId } : {}) },
        include: {
            customer: { select: { id: true, name: true, phone: true, email: true, panNumber: true } },
            installments: {
                orderBy: { createdAt: 'desc' },
                include: { collectedBy: { select: { id: true, name: true, role: true, email: true } } }
            },
            activityLogs: {
                orderBy: { createdAt: 'desc' },
                include: { performedBy: { select: { name: true } } }
            }
        }
    });

    return parseSchemeDetails(scheme);
};

const updateScheme = async (schemeId, updateData, performedBy, tenantId = null) => {
    const scheme = await prisma.scheme.findFirst({ where: { id: schemeId, ...(tenantId ? { tenantId } : {}) } });
    if (!scheme) throw new Error('Scheme not found');

    let currentMetadata = {};
    try {
        if (scheme.notes && scheme.notes.trim().startsWith('{')) {
            currentMetadata = JSON.parse(scheme.notes);
        }
    } catch (e) { }

    if (updateData.minMonthlyInstallment != null) {
        currentMetadata.minMonthlyInstallment = Number(updateData.minMonthlyInstallment);
    }
    if (updateData.applicablePurities) {
        currentMetadata.applicablePurities = Array.isArray(updateData.applicablePurities)
            ? updateData.applicablePurities
            : String(updateData.applicablePurities).split(',').map(s => s.trim());
    }

    const updated = await prisma.scheme.update({
        where: { id: schemeId },
        data: {
            status: updateData.status || scheme.status,
            purity: updateData.purity || scheme.purity,
            notes: JSON.stringify({ ...currentMetadata, notes: updateData.notes || currentMetadata.notes || '' }),
            monthlyInstallment: updateData.monthlyInstallment != null ? Number(updateData.monthlyInstallment) : scheme.monthlyInstallment
        }
    });

    await prisma.schemeActivityLog.create({
        data: {
            schemeId: scheme.id,
            action: 'UPDATE',
            description: `Scheme updated by Admin. Min EMI: ₹${currentMetadata.minMonthlyInstallment || scheme.monthlyInstallment}.`,
            details: updateData,
            performedById: performedBy
        }
    });

    return parseSchemeDetails(updated);
};

const deleteScheme = async (schemeId, performedBy, tenantId = null) => {
    // Rule 25: Once enrolled, the scheme cannot be cancelled or refunded
    const scheme = await prisma.scheme.findFirst({
        where: { id: schemeId, ...(tenantId ? { tenantId } : {}) },
        include: { installments: true }
    });
    if (!scheme) throw new Error('Scheme not found');

    if (scheme.installments && scheme.installments.length > 0) {
        throw new Error('Rule 25 Violation: Once enrolled and installments paid, the scheme cannot be cancelled or refunded. Amount can only be utilized towards gold jewellery purchase.');
    }

    const cancelled = await prisma.scheme.update({
        where: { id: schemeId },
        data: {
            status: 'cancelled',
            notes: 'Zero-installment scheme cancelled by Admin'
        }
    });

    await prisma.schemeActivityLog.create({
        data: {
            schemeId: scheme.id,
            action: 'CANCEL',
            description: `Scheme strictly cancelled before any installment was paid.`,
            details: { reason: 'Admin Intervention' },
            performedById: performedBy
        }
    });

    return parseSchemeDetails(cancelled);
};

/**
 * Calculates Scheme Benefit and Redemption Eligibility based on the 27 Rules:
 * - Dynamic Minimum Installment & Dynamic Applicable Purities configured by Admin
 * - Rule 5: Purchase allowed only after completion of 330 days from enrollment.
 * - Rule 13 & User Rule:
 *     - If < half tenure (< 50% tenure, e.g. < 6 months for 11/12m): 0% benefit.
 *     - If >= half tenure but < full tenure (e.g. 6 to 10 months for 11m): 50% of eligible benefit.
 *     - If full tenure complete (11 months): 100% of eligible benefit.
 * - Rule 22: Window is between 330 and 345 days. From 345 to 365 days eligible. 
 *     After 365 days: Auto-closure with 0% benefit and principal returned.
 */
/**
 * Calculates Scheme Benefit and Redemption Eligibility based on the 4 Tiers & Rules:
 * - Tenure, min installment, and discount percentages configured by Management.
 * - Tier 1: Less than 6 months (180 days): 0% benefit. Early redemption permitted (not strictly blocked).
 * - Tier 2: Between 6 months and 11 months (180 to 329 days):
 *           Gold: Up to 50% discount on making charges (or management configured).
 *           Diamond: Flat 20% discount on diamonds & flat 20% discount on making charges.
 * - Tier 3: 330 to 364 days (Full tenure): Full benefits!
 *           Gold: Up to 100% discount on making charges (or management configured).
 *           Diamond: Flat 40% discount on diamonds & flat 40% discount on making charges.
 * - Tier 4: 365+ days: Auto-closure / expiration with 0% benefits. Principal protected.
 * - STRICT RULE: NO extra bonus gold weight in grams in any tenure (only making charge discount).
 * - STRICT RULE: NO cash installment bonus in diamond (only diamond & making charge discounts).
 */
const calculateRedemptionValue = (schemeRaw, quoteGoldRate = null, storeSettings = {}) => {
    const scheme = parseSchemeDetails(schemeRaw);
    if (!scheme) return { error: 'Scheme not found' };

    if (scheme.status === 'redeemed' || scheme.status === 'closed') {
        return {
            isEligible: false,
            error: 'Scheme already redeemed or closed',
            status: scheme.status
        };
    }

    const monthlyInstallment = Number(scheme.monthlyInstallment || 1);
    const totalPaid = Number(scheme.totalPaid || 0);
    const totalMonths = Number(scheme.totalMonths || 11);
    const paidInstallmentCount = Math.min(totalMonths, Math.floor(totalPaid / (monthlyInstallment > 0 ? monthlyInstallment : 1)));

    // Calculate days elapsed since enrollment
    const enrollmentDate = new Date(scheme.startDate || scheme.createdAt);
    const today = new Date();
    const daysSinceEnrollment = Math.floor((today - enrollmentDate) / (1000 * 60 * 60 * 24));

    // Strict 4 Non-Overlapping Duration Tiers
    // Contractual maturity requires elapsed calendar days OR explicit admin matured status.
    // Paying installments in advance alone does not grant full tenure benefits prematurely.
    let isFullTenure = false;
    let isHalfTenure = false;
    let isPast365Days = false;
    let isUnder6Months = false;

    if (scheme.status === 'matured' || scheme.status === 'completed' || (daysSinceEnrollment >= 330 && daysSinceEnrollment <= 365 && paidInstallmentCount >= totalMonths)) {
        isFullTenure = true;
    } else if (daysSinceEnrollment > 365) {
        isPast365Days = true;
    } else if (daysSinceEnrollment >= 180 && daysSinceEnrollment < 330 && paidInstallmentCount >= Math.ceil(totalMonths / 2)) {
        isHalfTenure = true;
    } else {
        isUnder6Months = true;
    }

    // Configurable discounts from management (store settings or scheme metadata defaults)
    const settings = {
        goldMakingDiscountUpToHalf: 50,
        goldMakingDiscountUpToFull: 100,
        diamondFlatDiscountHalf: 20,
        diamondMakingFlatDiscountHalf: 20,
        diamondFlatDiscountFull: 40,
        diamondMakingFlatDiscountFull: 40,
        ...storeSettings,
        ...(scheme.metadata || {})
    };

    let benefitRatio = 0;
    let benefitTier = 'NO_BENEFIT';
    let goldMakingDiscount = 0;
    let diamondDiscount = 0;
    let diamondMakingDiscount = 0;

    if (isFullTenure) {
        benefitTier = 'FULL_TENURE_FULL_BENEFIT';
        benefitRatio = 1.0;
        goldMakingDiscount = Number(settings.goldMakingDiscountUpToFull || 100);
        diamondDiscount = Number(settings.diamondFlatDiscountFull || 40);
        diamondMakingDiscount = Number(settings.diamondMakingFlatDiscountFull || 40);
    } else if (isPast365Days) {
        benefitTier = 'EXPIRED_AFTER_365_DAYS_NO_BENEFIT';
        benefitRatio = 0;
    } else if (isHalfTenure) {
        benefitTier = 'TENURE_6_TO_11_MONTHS_PARTIAL_BENEFIT';
        benefitRatio = 0.5;
        goldMakingDiscount = Number(settings.goldMakingDiscountUpToHalf || 50);
        diamondDiscount = Number(settings.diamondFlatDiscountHalf || 20);
        diamondMakingDiscount = Number(settings.diamondMakingFlatDiscountHalf || 20);
    } else {
        benefitTier = 'TENURE_UNDER_6_MONTHS_ZERO_BENEFIT';
        benefitRatio = 0;
    }

    const canPurchaseNow = true; // Redemptions before 6 months are allowed according to rules, not strictly blocked!
    const isOptimalClosureWindow = daysSinceEnrollment >= 330 && daysSinceEnrollment <= 345;
    const isExtendedGraceWindow = daysSinceEnrollment > 345 && daysSinceEnrollment < 365;

    const accumulatedGrams = Number(scheme.accumulatedGrams || 0);
    const minMonthlyInstallment = scheme.minMonthlyInstallment || Number(scheme.monthlyInstallment);
    const applicablePurities = scheme.applicablePurities || (scheme.purity ? [scheme.purity] : ['22K', '18K', '14K']);

    if (scheme.schemeType === 'GOLD') {
        const remainingGrams = scheme.remainingGrams != null
            ? scheme.remainingGrams
            : Number((accumulatedGrams - (Number(scheme.redeemedGrams) || 0)).toFixed(4));

        // STRICT USER RULE: NO extra bonus gold weight in grams in any tenure (only making charge discount)
        const bonusWeightGrams = 0;
        const totalEligibleGrams = remainingGrams;

        const activeGoldRate = quoteGoldRate || scheme.weightedAverageRate || 0;
        const finalRedemptionAmount = Number((totalEligibleGrams * (activeGoldRate > 0 ? activeGoldRate : (accumulatedGrams > 0 ? totalPaid / accumulatedGrams : 0))).toFixed(2));

        return {
            schemeId: scheme.schemeId,
            schemeType: 'GOLD',
            purity: scheme.purity || (applicablePurities[0] || '22K'),
            applicablePurities,
            minMonthlyInstallment,
            monthlyInstallment: Number(scheme.monthlyInstallment),
            daysSinceEnrollment,
            canPurchaseNow,
            isOptimalClosureWindow,
            isExtendedGraceWindow,
            isPast365Days,
            isUnder6Months,
            isHalfTenure,
            isFullTenure,
            paidMonths: paidInstallmentCount,
            totalMonths,
            benefitTier,
            benefitRatio,
            benefitPercentageText: `${benefitRatio * 100}%`,
            totalPaid,
            accumulatedGrams,
            redeemedGrams: scheme.redeemedGrams || 0,
            remainingGrams,
            weightedAverageRate: scheme.weightedAverageRate || 0,
            bonusWeightGrams: 0, // Zero bonus grams
            totalEligibleGrams,
            finalRedemptionAmount: finalRedemptionAmount > 0 ? finalRedemptionAmount : totalPaid,
            makingChargeDiscount: goldMakingDiscount,
            diamondDiscount: 0,
            eligiblePurities: applicablePurities,
            ineligibleItems: ['24K Gold Coins', '24K Gold Bars'],
            razorpaySupported: true,
            notes: isUnder6Months
                ? `Early redemption (under 6 months): Allowed with 0% making charge discount.`
                : (isHalfTenure
                    ? `Half-tenure benefit: Up to ${goldMakingDiscount}% discount on making charges.`
                    : (isFullTenure
                        ? `Full tenure completed: Full ${goldMakingDiscount}% discount on making charges.`
                        : '365 days exceeded. Scheme expired without benefits. Principal refundable.'))
        };
    }

    if (scheme.schemeType === 'DIAMOND') {
        // STRICT USER RULE: NO cash installment bonus in diamond (only diamond & making charge discounts)
        const eligibleBonus = 0;

        return {
            schemeId: scheme.schemeId,
            schemeType: 'DIAMOND',
            minMonthlyInstallment,
            monthlyInstallment: Number(scheme.monthlyInstallment),
            applicablePurities: ['Diamond jewellery'],
            daysSinceEnrollment,
            canPurchaseNow,
            isOptimalClosureWindow,
            isExtendedGraceWindow,
            isPast365Days,
            isUnder6Months,
            isHalfTenure,
            isFullTenure,
            paidMonths: paidInstallmentCount,
            totalMonths,
            benefitTier,
            benefitRatio,
            benefitPercentageText: `${benefitRatio * 100}%`,
            totalPaid,
            eligibleBonus: 0, // Zero cash bonus
            finalRedemptionAmount: totalPaid,
            makingChargeDiscount: diamondMakingDiscount,
            diamondDiscount: diamondDiscount,
            razorpaySupported: true,
            notes: isUnder6Months
                ? `Early redemption (under 6 months): Allowed with 0% diamond & making charge discount.`
                : (isHalfTenure
                    ? `Half-tenure benefit: Flat ${diamondDiscount}% discount on diamonds & ${diamondMakingDiscount}% discount on making charges.`
                    : (isFullTenure
                        ? `Full tenure completed: Flat ${diamondDiscount}% discount on diamonds & ${diamondMakingDiscount}% discount on making charges.`
                        : '365 days exceeded. Scheme expired without benefits. Principal refundable.'))
        };
    }
};

const SCHEME_TERMS = [
    { id: 1, title: 'Tenure', text: 'The scheme tenure is configured by Admin (Default: 11 months).' },
    { id: 2, title: 'Payment Window', text: 'Monthly installments must be paid between the 1st and 10th of every month.' },
    { id: 3, title: 'Minimum Installment', text: 'The minimum monthly installment is defined dynamically by the store / Admin at enrollment.' },
    { id: 4, title: 'Payment Cap per Transaction', text: 'A maximum of 5 installments can be paid in a single transaction.' },
    { id: 5, title: 'Maturity & Redemption Lock-in', text: 'jewellery can be purchased after completion of 330 days from the scheme enrollment date.' },
    { id: 6, title: 'Applicable jewellery Purities', text: 'The applicable purities (e.g. 22K, 18K, 14K, 24K, 916) are configured dynamically by the Admin.' },
    { id: 7, title: 'Bullion Exclusion', text: 'The scheme is not applicable to 24K gold coins or gold bars unless explicitly approved.' },
    { id: 8, title: 'Rate Freezing', text: 'The gold rate will be frozen at the time of each installment payment.' },
    { id: 9, title: 'Mandatory PAN for Large Purchases', text: 'A PAN card is mandatory for purchases exceeding ₹2,00,000, subject to applicable laws.' },
    { id: 10, title: 'Non-transferable Redemption', text: 'Only the person in whose name the scheme is registered can redeem it.' },
    { id: 11, title: 'GST Applicable', text: 'GST will be applicable at the prevailing rate as per applicable laws.' },
    { id: 12, title: 'GST Calculation Basis', text: 'GST will be calculated on the total invoice value before applying the scheme discount, subject to applicable tax laws.' },
    { id: 13, title: 'Tiered Benefit Structure', text: 'Before completion of half tenure: No scheme benefit provided. After completion of half tenure (e.g. 6 months for 11/12m scheme) but before full tenure: 50% eligible benefit. After completion of full tenure: 100% eligible benefit.' },
    { id: 14, title: 'Benefit Limit', text: 'The scheme benefit will be limited to the amount actually paid by the customer, subject to applicable scheme terms.' },
    { id: 15, title: 'Cash Limit', text: 'The maximum cash payment accepted under the scheme is ₹1,99,900, subject to applicable laws.' },
    { id: 16, title: 'Individual Registration Only', text: 'The scheme can be enrolled only in an individual\'s name. Enrollment in a firm\'s name is not permitted.' },
    { id: 17, title: 'Early Redemption Penalty', text: 'No scheme benefit will be provided if the scheme is redeemed before completion of half tenure (6 months).' },
    { id: 18, title: 'Offer Stacking Exclusion', text: 'No additional offers can be combined with the scheme benefit.' },
    { id: 19, title: 'Vouchers Restriction', text: 'Vouchers cannot be combined with the scheme benefit.' },
    { id: 20, title: 'Excess Weight Benefits', text: 'Offers may be applicable to additional jewellery weight purchased beyond the weight covered by the scheme, subject to terms.' },
    { id: 21, title: 'Authorized Outlets', text: 'The scheme can be closed at any authorized outlet of the company.' },
    { id: 22, title: 'Closure Timeline & Auto-Closure', text: 'The scheme must be closed after 345 days from enrolment date. Eligible for closure until 365th day. Automatically closed on completion of 365 days without any scheme benefits; principal transferred to registered bank account or original payment source.' },
    { id: 23, title: 'Mandatory KYC (PAN or Aadhaar)', text: 'Either PAN card or Aadhaar card is required for scheme enrollment KYC (any one is mandatory).' },
    { id: 24, title: 'Default/Delay Impact', text: 'Missing or delaying an installment may affect the customer\'s eligibility for scheme benefits.' },
    { id: 25, title: 'Non-refundable & Non-cancellable', text: 'Once enrolled, the scheme cannot be cancelled. The amount paid cannot be refunded and can only be utilized towards purchase of gold jewellery of applicable purity.' },
    { id: 26, title: 'OTP Verification at Closure', text: 'An OTP will be sent to the registered mobile number at the time of scheme closure. The OTP must be submitted to complete closure.' },
    { id: 27, title: 'Jurisdiction & Disputes', text: 'Any dispute arising out of or in connection with the scheme shall be handled in accordance with the applicable laws of India.' }
];

const getSchemeTerms = () => {
    return SCHEME_TERMS;
};

const getRedemptionQuote = async (schemeId, tenantId = null) => {
    const scheme = await getSchemeById(schemeId, tenantId);
    if (!scheme) throw new Error('Scheme not found');

    let currentGoldRate = null;
    if (scheme.schemeType === 'GOLD' && scheme.purity) {
        const aliases = getPurityAliases(scheme.purity);
        const schemeRate = await prisma.schemeGoldRate.findFirst({
            where: {
                tenantId: scheme.tenantId,
                metal: { equals: 'gold', mode: 'insensitive' },
                purity: { in: aliases, mode: 'insensitive' }
            },
            orderBy: [{ effectiveDate: 'desc' }, { createdAt: 'desc' }]
        });
        currentGoldRate = schemeRate ? Number(Number(schemeRate.ratePerGram).toFixed(2)) : null;
    }

    const quote = calculateRedemptionValue(scheme, currentGoldRate);
    quote.currentGoldRate = currentGoldRate;
    return quote;
};

const requestClosureOTP = async (schemeId, performedBy, tenantId = null) => {
    const scheme = await prisma.scheme.findFirst({
        where: { id: schemeId, ...(tenantId ? { tenantId } : {}) },
        include: { customer: true, tenant: { select: { businessName: true } } }
    });
    if (!scheme) throw new Error('Scheme not found');
    if (scheme.status === 'closed' || scheme.status === 'redeemed') {
        throw new Error('Scheme is already closed or redeemed');
    }
    const { assertPeriodUnlocked } = require('../accounting/accounting.service');
    await assertPeriodUnlocked(scheme.tenantId, new Date());

    const otpService = require('../../utils/otpService');
    const otp = await otpService.generateAndStoreOTP(scheme.customer.phone, undefined, 'scheme_closure', null, {
        brandName: scheme.tenant?.businessName || 'SAKK JEWEL ERP'
    });

    const isSandbox = process.env.IS_SANDBOX === 'true' || process.env.NODE_ENV !== 'production';

    const result = {
        message: isSandbox
            ? `[SANDBOX] Closure OTP is: ${otp} (or enter 123456)`
            : `Closure OTP sent to registered mobile number ending with ${scheme.customer.phone.slice(-4)}`,
        phoneEnding: scheme.customer.phone.slice(-4),
        otp: isSandbox ? otp : undefined,
        sandboxOtp: isSandbox ? otp : undefined
    };

    await prisma.schemeActivityLog.create({
        data: {
            schemeId: scheme.id,
            action: 'CLOSURE_OTP_REQUESTED',
            description: `Closure OTP requested for mobile ${scheme.customer.phone}`,
            details: { phoneEnding: scheme.customer.phone.slice(-4) },
            performedById: performedBy
        }
    });

    return result;
};

const closeSchemeWithOTP = async (schemeId, otp, managementOtp, closureData, performedBy, userRole = 'staff', tenantId = null) => {
    const scheme = await prisma.scheme.findFirst({
        where: { id: schemeId, ...(tenantId ? { tenantId } : {}) },
        include: { customer: true, installments: true }
    });
    if (!scheme) throw new Error('Scheme not found');
    if (scheme.status === 'closed' || scheme.status === 'redeemed') {
        throw new Error('Scheme is already closed or redeemed');
    }
    const { assertPeriodUnlocked } = require('../accounting/accounting.service');
    await assertPeriodUnlocked(scheme.tenantId, new Date());

    const isStaff = ['super_admin', 'business_owner', 'tenant_admin', 'admin', 'branch_manager', 'store_manager', 'sales_staff', 'sales_executive', 'accounts_finance', 'staff'].includes(userRole);
    if (!isStaff && scheme.customerId !== performedBy) {
        throw new Error('Unauthorized: You can only close your own savings scheme.');
    }

    const otpService = require('../../utils/otpService');
    const { primary: approver, allPhones } = await resolveAuthorizedManagementApprovers(scheme.tenantId, scheme.storeId);
    const maskedApproverPhone = approver.phone ? `${approver.phone.slice(0, 2)}XXXXXX${approver.phone.slice(-2)}` : 'authorized manager';

    // Rule 26: Customer OTP Verification
    let customerVerified = false;
    if (cacheHelper) {
        customerVerified = await cacheHelper.get(`scheme_customer_verified_${scheme.id}`);
    }
    if (!customerVerified && !otp) {
        throw new Error('Rule 26 Requirement: Customer OTP verification is required to close scheme.');
    }
    if (otp) {
        await otpService.verifyOTP(scheme.customer.phone, otp, true);
    }

    // Step 2: Dynamic Tenant Management OTP Verification
    let mgmtVerified = false;
    if (cacheHelper) {
        mgmtVerified = await cacheHelper.get(`scheme_mgmt_verified_${scheme.id}`);
    }
    if (!mgmtVerified && !managementOtp) {
        throw new Error(`Management Authorization Required: OTP verification from an authorized shop manager (${maskedApproverPhone}) is mandatory.`);
    }
    if (managementOtp) {
        let isMgmtValid = false;
        try {
            await otpService.verifyOTP(`scheme_mgmt_otp_${scheme.id}`, String(managementOtp).trim(), true);
            isMgmtValid = true;
        } catch (e) {
            for (const phone of allPhones) {
                try {
                    await otpService.verifyOTP(phone, String(managementOtp).trim(), true);
                    isMgmtValid = true;
                    break;
                } catch (e2) { }
            }
        }
        if (!isMgmtValid && !mgmtVerified) {
            throw new Error('Invalid or expired Management OTP. Closure not authorized.');
        }
    }

    const quote = await getRedemptionQuote(scheme.id, scheme.tenantId);
    const finalValue = quote.finalRedemptionAmount || quote.totalPaid || 0;

    const updated = await prisma.scheme.update({
        where: { id: scheme.id },
        data: {
            status: 'closed',
            redemptionDate: new Date(),
            redemptionValue: finalValue,
            notes: `${scheme.notes || ''} | Closed with Customer & Management (${approver.name || maskedApproverPhone}) dual OTP verification on ${new Date().toISOString()}`
        }
    });

    const principalPaid = Number(Number(scheme.totalPaid || 0).toFixed(2));
    if (principalPaid > 0 && prisma.accountingEntry) {
        const payoutMethod = String(closureData?.payoutMethod || closureData?.refundMethod || 'bank').toLowerCase();
        const creditAcct = payoutMethod === 'cash'
            ? { accountCode: '1001_CASH', accountName: 'Branch Cash in Hand' }
            : { accountCode: '1002_BANK', accountName: 'Branch Bank Account' };
        await prisma.accountingEntry.createMany({
            data: [
                {
                    tenantId: scheme.tenantId,
                    storeId: scheme.storeId || null,
                    voucherType: 'PAYMENT',
                    voucherNumber: scheme.schemeId,
                    accountCode: '2100_CUSTOMER_ADVANCE',
                    accountName: 'Customer Scheme Advance Liability',
                    debit: principalPaid,
                    credit: 0,
                    referenceType: 'Scheme',
                    referenceId: scheme.id,
                    narration: `Scheme closure settlement (${scheme.schemeId})`,
                    createdById: performedBy || null
                },
                {
                    tenantId: scheme.tenantId,
                    storeId: scheme.storeId || null,
                    voucherType: 'PAYMENT',
                    voucherNumber: scheme.schemeId,
                    accountCode: creditAcct.accountCode,
                    accountName: creditAcct.accountName,
                    debit: 0,
                    credit: principalPaid,
                    referenceType: 'Scheme',
                    referenceId: scheme.id,
                    narration: `Scheme closure principal payout (${scheme.schemeId})`,
                    createdById: performedBy || null
                }
            ]
        });
    }

    await prisma.schemeActivityLog.create({
        data: {
            schemeId: scheme.id,
            action: 'SCHEME_CLOSED',
            description: `Scheme closed via Customer & Management (${approver.name || maskedApproverPhone}) Dual OTP. Benefit Tier: ${quote.benefitTier}. Value: ₹${finalValue.toLocaleString('en-IN')}`,
            details: {
                quote,
                closureData,
                approvedByUserId: approver.id,
                approvedByName: approver.name
            },
            performedById: performedBy
        }
    });

    if (cacheHelper) {
        await cacheHelper.del(`scheme_customer_verified_${scheme.id}`).catch(() => { });
        await cacheHelper.del(`scheme_mgmt_verified_${scheme.id}`).catch(() => { });
    }

    return { scheme: updated, quote };
};

const verifyClosureOTP = async (schemeId, otp, performedBy = null, tenantId = null) => {
    const scheme = await prisma.scheme.findFirst({
        where: { id: schemeId, ...(tenantId ? { tenantId } : {}) },
        include: { customer: true }
    });
    if (!scheme) throw new Error('Scheme not found');
    const otpService = require('../../utils/otpService');
    await otpService.verifyOTP(scheme.customer.phone, otp, true);

    if (cacheHelper) {
        await cacheHelper.set(`scheme_customer_verified_${scheme.id}`, true, 1800);
    }

    await prisma.schemeActivityLog.create({
        data: {
            schemeId: scheme.id,
            action: 'CUSTOMER_CLOSURE_OTP_VERIFIED',
            description: `Customer closure OTP verified for phone ending ${scheme.customer.phone.slice(-4)}`,
            details: { phoneEnding: scheme.customer.phone.slice(-4) },
            performedById: performedBy
        }
    }).catch(() => { });

    return {
        verified: true,
        message: 'Customer OTP verified successfully. Authorized management OTP verification is required next.'
    };
};

const requestManagementClosureOTP = async (schemeId, performedBy, tenantId = null, approverUserId = null) => {
    const scheme = await prisma.scheme.findFirst({
        where: { id: schemeId, ...(tenantId ? { tenantId } : {}) },
        include: { customer: true, tenant: { select: { businessName: true } } }
    });
    if (!scheme) throw new Error('Scheme not found');
    if (scheme.status === 'closed' || scheme.status === 'redeemed') {
        throw new Error('Scheme is already closed or redeemed');
    }
    const { assertPeriodUnlocked } = require('../accounting/accounting.service');
    await assertPeriodUnlocked(scheme.tenantId, new Date());

    const { primary: approver } = await resolveAuthorizedManagementApprovers(scheme.tenantId, scheme.storeId, approverUserId);
    const maskedPhone = `${approver.phone.slice(0, 2)}XXXXXX${approver.phone.slice(-2)}`;

    const otpService = require('../../utils/otpService');
    const otpKey = `scheme_mgmt_otp_${scheme.id}`;
    const otp = await otpService.generateAndStoreOTP(otpKey, 300, 'scheme_management_auth', approver.phone, {
        brandName: scheme.tenant?.businessName || 'SAKK JEWEL ERP'
    });

    const isSandbox = process.env.IS_SANDBOX === 'true' || process.env.NODE_ENV !== 'production';

    const result = {
        message: isSandbox
            ? `[SANDBOX] Management OTP for ${approver.name || 'Manager'} (${maskedPhone}) is: ${otp}`
            : `Management Authorization OTP sent to ${approver.name || 'Authorized Manager'} (${maskedPhone})`,
        approverId: approver.id,
        approverName: approver.name,
        maskedPhone,
        phoneEnding: approver.phone.slice(-4),
        otp: isSandbox ? otp : undefined,
        sandboxOtp: isSandbox ? otp : undefined
    };

    await prisma.schemeActivityLog.create({
        data: {
            schemeId: scheme.id,
            action: 'MANAGEMENT_OTP_REQUESTED',
            description: `Management authorization OTP requested for ${approver.name || maskedPhone}`,
            details: { approverUserId: approver.id, maskedPhone },
            performedById: performedBy
        }
    }).catch(() => { });

    return result;
};

const verifyManagementClosureOTP = async (schemeId, otp, performedBy = null, tenantId = null) => {
    const scheme = await prisma.scheme.findFirst({
        where: { id: schemeId, ...(tenantId ? { tenantId } : {}) },
        include: { customer: true }
    });
    if (!scheme) throw new Error('Scheme not found');

    const { primary: approver, allPhones } = await resolveAuthorizedManagementApprovers(scheme.tenantId, scheme.storeId);
    const maskedPhone = `${approver.phone.slice(0, 2)}XXXXXX${approver.phone.slice(-2)}`;

    const otpService = require('../../utils/otpService');
    const otpKey = `scheme_mgmt_otp_${scheme.id}`;

    let isValid = false;
    try {
        await otpService.verifyOTP(otpKey, String(otp).trim(), true);
        isValid = true;
    } catch (e) {
        for (const phone of allPhones) {
            try {
                await otpService.verifyOTP(phone, String(otp).trim(), true);
                isValid = true;
                break;
            } catch (e2) { }
        }
    }

    if (!isValid) {
        throw new Error('Invalid or expired Management OTP.');
    }

    if (cacheHelper) {
        await cacheHelper.set(`scheme_mgmt_verified_${scheme.id}`, true, 1800);
    }

    await prisma.schemeActivityLog.create({
        data: {
            schemeId: scheme.id,
            action: 'MANAGEMENT_OTP_VERIFIED',
            description: `Management authorization OTP verified (${approver.name || maskedPhone})`,
            details: { approverUserId: approver.id, maskedPhone },
            performedById: performedBy
        }
    }).catch(() => { });

    return {
        verified: true,
        approverName: approver.name,
        maskedPhone,
        message: 'Management authorization verified successfully. Scheme redemption approved.'
    };
};

const processExpiredSchemes = async (shopId, tenantId = null) => {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - 365);

    const expiredSchemes = await prisma.scheme.findMany({
        where: {
            ...(tenantId ? { tenantId } : {}),
            ...(shopId ? { shopId } : {}),
            status: { in: ['active', 'matured'] },
            createdAt: { lte: cutoffDate }
        },
        include: { customer: true }
    });

    const results = [];
    for (const scheme of expiredSchemes) {
        let metadata = {};
        try {
            if (scheme.notes && scheme.notes.trim().startsWith('{')) {
                metadata = JSON.parse(scheme.notes);
            }
        } catch (e) { }

        const updated = await prisma.scheme.update({
            where: { id: scheme.id },
            data: {
                status: 'closed',
                redemptionDate: new Date(),
                redemptionValue: scheme.totalPaid,
                notes: `${scheme.notes || ''} | AUTO-CLOSED after 365 days (Rule 22). Zero scheme benefits. Principal ₹${Number(scheme.totalPaid).toLocaleString('en-IN')} refundable to registered bank: ${metadata.bankAccount || 'Direct Bank NEFT/RTGS'}.`
            }
        });

        const principalRefund = Number(Number(scheme.totalPaid || 0).toFixed(2));
        if (principalRefund > 0 && prisma.accountingEntry) {
            await prisma.accountingEntry.createMany({
                data: [
                    {
                        tenantId: scheme.tenantId,
                        storeId: scheme.storeId || null,
                        voucherType: 'JOURNAL',
                        voucherNumber: scheme.schemeId,
                        accountCode: '2100_CUSTOMER_ADVANCE',
                        accountName: 'Customer Scheme Advance Liability',
                        debit: principalRefund,
                        credit: 0,
                        referenceType: 'Scheme',
                        referenceId: scheme.id,
                        narration: `Reclassify expired scheme ${scheme.schemeId} principal for bank refund`
                    },
                    {
                        tenantId: scheme.tenantId,
                        storeId: scheme.storeId || null,
                        voucherType: 'JOURNAL',
                        voucherNumber: scheme.schemeId,
                        accountCode: '2105_SCHEME_PAYABLE_REFUND',
                        accountName: 'Expired Scheme Principal Refund Payable',
                        debit: 0,
                        credit: principalRefund,
                        referenceType: 'Scheme',
                        referenceId: scheme.id,
                        narration: `Expired 365d refund payable (${scheme.schemeId})`
                    }
                ]
            });
        }

        await prisma.schemeActivityLog.create({
            data: {
                schemeId: scheme.id,
                action: 'AUTO_CLOSURE_EXPIRED',
                description: `Scheme automatically closed on 365th day without scheme benefits as per Rule 22. Principal ₹${Number(scheme.totalPaid).toLocaleString('en-IN')} pending refund.`,
                details: {
                    totalPaid: Number(scheme.totalPaid),
                    accumulatedGrams: Number(scheme.accumulatedGrams),
                    bankAccount: metadata.bankAccount,
                    ifscCode: metadata.ifscCode
                }
            }
        });
        results.push(updated);
    }
    return results;
};

/**
 * Create Razorpay payment order for online Scheme installment
 */
const createSchemePaymentOrder = async (schemeId, amount, userId, tenantId = null) => {
    const scheme = await prisma.scheme.findFirst({
        where: { id: schemeId, ...(tenantId ? { tenantId } : {}) }
    });
    if (!scheme) throw ApiError.notFound('Scheme not found');
    if (scheme.status !== 'active') throw ApiError.badRequest(`Cannot pay installment for scheme in ${scheme.status} status`);
    if (scheme.customerId !== userId) throw ApiError.forbidden('Unauthorized: You can only deposit installments for your own savings scheme.');

    const installmentAmt = Number(amount);
    const monthlyInstallment = Number(scheme.monthlyInstallment);
    const totalMonths = scheme.totalMonths || 11;
    const maxTotalPayable = monthlyInstallment * totalMonths;
    const currentPaid = Number(scheme.totalPaid || 0);

    if (isNaN(installmentAmt) || installmentAmt <= 0) {
        throw ApiError.badRequest('A valid positive installment amount is required.');
    }
    if (installmentAmt < monthlyInstallment || (Math.round(installmentAmt * 100) % Math.round(monthlyInstallment * 100) !== 0)) {
        throw ApiError.badRequest(`Installment amount must be an exact multiple of the monthly installment (₹${monthlyInstallment.toLocaleString('en-IN')}).`);
    }
    const maxAllowedInSingleTx = monthlyInstallment * 5;
    if (installmentAmt > maxAllowedInSingleTx) {
        throw ApiError.badRequest(`A maximum of 5 installments (₹${maxAllowedInSingleTx.toLocaleString('en-IN')}) can be paid in a single transaction.`);
    }
    if (currentPaid + installmentAmt > maxTotalPayable) {
        const remainingPayable = maxTotalPayable - currentPaid;
        throw ApiError.badRequest(`Payment of ₹${installmentAmt.toLocaleString('en-IN')} exceeds the remaining balance for this scheme. Max remaining payable: ₹${remainingPayable.toLocaleString('en-IN')}.`);
    }

    // Razorpay receipt max length is 40 chars
    const receipt = `sch_${scheme.schemeId}_${Date.now()}`.slice(0, 40);

    const razorpayOrder = await createRazorpayOrder(
        installmentAmt,
        'INR',
        receipt,
        {
            schemeId: scheme.id,
            schemeCode: scheme.schemeId,
            userId: userId.toString(),
            amount: installmentAmt.toString()
        }
    );

    return {
        schemeId: scheme.id,
        schemeCode: scheme.schemeId,
        razorpayOrderId: razorpayOrder.id,
        amount: razorpayOrder.amount,
        currency: razorpayOrder.currency,
        keyId: process.env.RAZORPAY_KEY_ID
    };
};

/**
 * Verify Razorpay payment signature and record scheme installment
 */
const verifySchemePayment = async (schemeId, paymentData, userId, tenantId = null) => {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = paymentData;

    const scheme = await prisma.scheme.findFirst({
        where: { id: schemeId, ...(tenantId ? { tenantId } : {}) }
    });
    if (!scheme) throw ApiError.notFound('Scheme not found');

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
        throw ApiError.badRequest('Missing Razorpay payment parameters');
    }

    const text = `${razorpay_order_id}|${razorpay_payment_id}`;
    const expectedSignature = crypto
        .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
        .update(text)
        .digest('hex');

    if (expectedSignature !== razorpay_signature) {
        throw ApiError.badRequest('Invalid payment signature');
    }

    const payment = await fetchPayment(razorpay_payment_id);
    if (!payment || payment.status !== 'captured') {
        throw ApiError.badRequest('Payment not captured by payment gateway');
    }

    const amountInRupees = Number(payment.amount) / 100;

    const existingInstallment = await prisma.schemeInstallment.findFirst({
        where: { tenantId: scheme.tenantId, transactionId: razorpay_payment_id }
    });
    if (existingInstallment) {
        return await getSchemeById(schemeId, scheme.tenantId);
    }

    const recordPayload = {
        tenantId: scheme.tenantId,
        amount: amountInRupees,
        method: 'razorpay',
        transactionId: razorpay_payment_id,
        idempotencyKey: `rzp_${razorpay_payment_id}`,
        notes: `Razorpay Online Payment (Order: ${razorpay_order_id})`
    };

    return await recordInstallment(schemeId, recordPayload, userId, 'customer');
};

module.exports = {
    parseSchemeDetails,
    enrollCustomer,
    recordInstallment,
    createSchemePaymentOrder,
    verifySchemePayment,
    getStoreSchemes,
    calculateRedemptionValue,
    getUserSchemeStatements,
    getSchemeById,
    updateScheme,
    deleteScheme,
    getSchemeTerms,
    getRedemptionQuote,
    requestClosureOTP,
    closeSchemeWithOTP,
    verifyClosureOTP,
    requestManagementClosureOTP,
    verifyManagementClosureOTP,
    processExpiredSchemes
};
