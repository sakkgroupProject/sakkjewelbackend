const prisma = require('../../config/prisma');
const ApiError = require('../../utils/ApiError');
const { hashPassword } = require('../../utils/hash');
const { generateTokens } = require('../../utils/jwt');
const { USER_ROLES, SUBSCRIPTION_STATUS } = require('../../utils/constants');

const slugify = (str) =>
  String(str || 'shop')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'shop';

/**
 * Complete self-service jewellery shop registration:
 * Creates Tenant + TenantSetting + Trial/Initial Subscription + Primary Branch
 * + BranchInvoiceSettings + Owner User + TenantMembership + Default Gold Rates & Categories.
 */
const registerShopTenant = async (payload) => {
  const {
    businessName,
    legalName,
    ownerName,
    ownerPhone,
    ownerEmail,
    password,
    address,
    city,
    state,
    pincode,
    gstin,
    pan,
    cin,
    branchName,
    branchCode,
    invoicePrefix,
    planCode = 'starter',
    billingCycle = 'monthly',
    initialGoldRate22k = 7200
  } = payload;

  if (!businessName || !ownerName || !ownerPhone || !password) {
    throw ApiError.badRequest('Business name, owner name, phone, and password are required');
  }

  const cleanPhone = String(ownerPhone).replace(/\D/g, '').slice(-10);
  if (cleanPhone.length !== 10) {
    throw ApiError.badRequest('Valid 10-digit owner phone number is required');
  }

  const plan = await prisma.subscriptionPlan.findFirst({
    where: { OR: [{ code: planCode }, { id: planCode }], isActive: true }
  });
  if (!plan) {
    throw ApiError.badRequest(`Subscription plan "${planCode}" not found`);
  }

  const hashedPassword = await hashPassword(password);
  const baseSlug = slugify(businessName);

  const result = await prisma.$transaction(async (tx) => {
    const tenantCount = await tx.tenant.count();
    const tenantCode = `TEN-${String(tenantCount + 1).padStart(3, '0')}`;

    let slug = baseSlug;
    const existingSlug = await tx.tenant.findUnique({ where: { slug } });
    if (existingSlug) {
      slug = `${baseSlug}-${Date.now().toString().slice(-4)}`;
    }

    const tenant = await tx.tenant.create({
      data: {
        code: tenantCode,
        businessName,
        legalName: legalName || businessName,
        slug,
        ownerName,
        ownerPhone: cleanPhone,
        ownerEmail: ownerEmail || null,
        address: address || '',
        city: city || '',
        state: state || '',
        pincode: pincode || '',
        gstin: gstin || null,
        pan: pan || null,
        cin: cin || null,
        status: SUBSCRIPTION_STATUS.TRIAL
      }
    });

    if (typeof tx.$executeRaw === 'function') {
      await tx.$executeRaw`SELECT set_config('app.is_platform_admin', 'false', true)`;
      await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${String(tenant.id)}, true)`;
    }

    await tx.tenantSetting.create({
      data: { tenantId: tenant.id }
    });

    const now = new Date();
    const trialEndsAt = new Date(now);
    trialEndsAt.setDate(trialEndsAt.getDate() + (plan.trialDays || 14));

    const subscription = await tx.subscription.create({
      data: {
        tenantId: tenant.id,
        planId: plan.id,
        billingCycle,
        status: SUBSCRIPTION_STATUS.TRIAL,
        startDate: now,
        currentPeriodStart: now,
        currentPeriodEnd: trialEndsAt,
        trialEndsAt
      },
      include: { plan: true }
    });

    const resolvedBranchCode = (
      branchCode ||
      `${slug.slice(0, 4).toUpperCase()}-MAIN-01`
    ).toUpperCase();
    const resolvedBranchName = branchName || 'Main Branch';
    const resolvedPrefix = (invoicePrefix || resolvedBranchCode.slice(0, 8)).toUpperCase();
    const stateCode = gstin && String(gstin).length >= 2 ? String(gstin).slice(0, 2) : null;

    const primaryBranch = await tx.store.create({
      data: {
        tenantId: tenant.id,
        name: resolvedBranchName,
        shop_id: resolvedBranchCode,
        isPrimary: true,
        address: address || 'Main Showroom Address',
        city: city || 'City',
        state: state || 'State',
        stateCode,
        placeOfSupply: city && state ? `${city}, ${state}` : null,
        pincode: pincode || '400001',
        phone: cleanPhone,
        email: ownerEmail || null,
        gstin: gstin || null,
        pan: pan || null,
        cin: cin || null,
        status: 'active',
        isActive: true
      }
    });

    const invoiceSettings = await tx.branchInvoiceSettings.create({
      data: {
        tenantId: tenant.id,
        storeId: primaryBranch.id,
        businessName: legalName || businessName,
        displayName: `${businessName} — ${resolvedBranchName}`,
        address: address || 'Main Showroom Address',
        city: city || null,
        state: state || null,
        pincode: pincode || null,
        phone: cleanPhone,
        email: ownerEmail || null,
        gstin: gstin || null,
        pan: pan || null,
        cin: cin || null,
        stateCode,
        placeOfSupply: city && state ? `${city}, ${state}` : null,
        invoicePrefix: resolvedPrefix,
        invoiceFooter: `Thank you for shopping with ${businessName}. Powered by SAKK JEWEL ERP.`,
        termsConditions: '1. Goods once sold cannot be returned without original invoice.\n2. Subject to local jurisdiction.',
        taxConfiguration: { defaultGstRate: 3, cgstRate: 1.5, sgstRate: 1.5 },
        invoiceTemplateId: 'a4'
      }
    });

    const ownerUser = await tx.user.create({
      data: {
        tenantId: tenant.id,
        homeBranchId: primaryBranch.id,
        name: ownerName,
        phone: cleanPhone,
        email: ownerEmail || null,
        password: hashedPassword,
        role: USER_ROLES.BUSINESS_OWNER,
        isActive: true,
        isPhoneVerified: true,
        isEmailVerified: Boolean(ownerEmail)
      }
    });

    await tx.store.update({
      where: { id: primaryBranch.id },
      data: { managerId: ownerUser.id }
    });

    const membership = await tx.tenantMembership.create({
      data: {
        tenantId: tenant.id,
        userId: ownerUser.id,
        roleCode: USER_ROLES.BUSINESS_OWNER,
        primaryBranchId: primaryBranch.id,
        authorizedBranchIds: [primaryBranch.id],
        canAccessAllBranches: true,
        canApproveManagementOtp: true,
        isActive: true
      }
    });

    // Seed initial gold rates for this tenant
    const base22k = Number(initialGoldRate22k) || 7200;
    const rate24k = Math.round((base22k * 24) / 22);
    const defaultRates = [
      { purity: '22K', ratePerGram: base22k },
      { purity: '24K', ratePerGram: rate24k },
      { purity: '18K', ratePerGram: Math.round((base22k * 18) / 22) },
      { purity: '14K', ratePerGram: Math.round((base22k * 14) / 22) },
      { purity: '99.9', ratePerGram: Math.round(rate24k * 0.999) },
      { purity: '99.5', ratePerGram: Math.round(rate24k * 0.995) }
    ];

    for (const r of defaultRates) {
      await tx.goldRate.create({
        data: { tenantId: tenant.id, metal: 'gold', purity: r.purity, ratePerGram: r.ratePerGram }
      });
      await tx.schemeGoldRate.create({
        data: { tenantId: tenant.id, metal: 'gold', purity: r.purity, ratePerGram: r.ratePerGram }
      });
    }

    // Seed standard jewellery categories for this tenant
    const defaultCategories = ['Rings', 'Necklaces', 'Bangles', 'Earrings', 'Chains', 'Mangalsutra', 'Bracelets', 'Coins & Bars'];
    for (let idx = 0; idx < defaultCategories.length; idx++) {
      const catName = defaultCategories[idx];
      await tx.category.create({
        data: {
          tenantId: tenant.id,
          name: catName,
          slug: slugify(catName),
          order: idx + 1,
          isActive: true
        }
      });
    }

    return {
      tenant,
      subscription,
      primaryBranch: { ...primaryBranch, invoiceSettings },
      ownerUser,
      membership
    };
  });

  const tokens = generateTokens(result.ownerUser.id, result.ownerUser.role, {
    tenantId: result.tenant.id
  });

  await prisma.user.update({
    where: { id: result.ownerUser.id },
    data: { refreshToken: tokens.refreshToken, lastLogin: new Date() }
  });

  const { password: _, refreshToken: __, ...safeUser } = result.ownerUser;

  return {
    tenant: result.tenant,
    subscription: result.subscription,
    primaryBranch: result.primaryBranch,
    user: safeUser,
    membership: result.membership,
    tokens
  };
};

const getTenantProfile = async (tenantId) => {
  const tenant = await prisma.tenant.findUnique({
    where: { id: tenantId },
    include: {
      settings: true,
      subscription: { include: { plan: true } },
      branches: {
        include: { invoiceSettings: true },
        orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }]
      }
    }
  });
  if (!tenant) throw ApiError.notFound('Tenant not found');
  return tenant;
};

const updateTenantProfile = async (tenantId, data) => {
  const {
    businessName,
    legalName,
    ownerName,
    ownerEmail,
    address,
    city,
    state,
    pincode,
    gstin,
    pan,
    cin,
    logoUrl,
    settings
  } = data;

  const tenant = await prisma.tenant.update({
    where: { id: tenantId },
    data: {
      ...(businessName !== undefined && { businessName }),
      ...(legalName !== undefined && { legalName }),
      ...(ownerName !== undefined && { ownerName }),
      ...(ownerEmail !== undefined && { ownerEmail }),
      ...(address !== undefined && { address }),
      ...(city !== undefined && { city }),
      ...(state !== undefined && { state }),
      ...(pincode !== undefined && { pincode }),
      ...(gstin !== undefined && { gstin }),
      ...(pan !== undefined && { pan }),
      ...(cin !== undefined && { cin }),
      ...(logoUrl !== undefined && { logoUrl })
    },
    include: { settings: true }
  });

  if (settings && typeof settings === 'object') {
    await prisma.tenantSetting.upsert({
      where: { tenantId },
      update: {
        ...(settings.currency !== undefined && { currency: settings.currency }),
        ...(settings.timezone !== undefined && { timezone: settings.timezone }),
        ...(settings.defaultGstRate !== undefined && { defaultGstRate: Number(settings.defaultGstRate) }),
        ...(settings.allowNegativeStock !== undefined && { allowNegativeStock: Boolean(settings.allowNegativeStock) }),
        ...(settings.requirePanAbove !== undefined && { requirePanAbove: Number(settings.requirePanAbove) }),
        ...(settings.preferences !== undefined && { preferences: settings.preferences })
      },
      create: { tenantId, ...settings }
    });
  }

  return await getTenantProfile(tenantId);
};

/**
 * Lists tenant-specific authorized management approvers (replaces hardcoded OTP phone).
 */
const getAuthorizedManagementApprovers = async (tenantId, branchId = null) => {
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
      user: { select: { id: true, name: true, phone: true, email: true, role: true, isActive: true } }
    }
  });

  return memberships
    .filter((m) => m.user && m.user.isActive)
    .filter((m) => {
      if (!branchId || m.canAccessAllBranches) return true;
      return m.primaryBranchId === branchId || (m.authorizedBranchIds || []).includes(branchId);
    })
    .map((m) => ({
      membershipId: m.id,
      userId: m.user.id,
      name: m.user.name,
      maskedPhone: m.user.phone ? `${m.user.phone.slice(0, 2)}XXXXXX${m.user.phone.slice(-2)}` : '',
      roleCode: m.roleCode
    }));
};

const exportTenantData = async (tenantId) => {
  const MAX_EXPORT_ROWS = 10000;
  const [tenant, branches, products, customers, vendors, posOrders, schemes, creditMemos, accountingEntries] =
    await Promise.all([
      prisma.tenant.findUnique({ where: { id: tenantId }, include: { settings: true, subscription: { include: { plan: true } } } }),
      prisma.store.findMany({ where: { tenantId }, include: { invoiceSettings: true }, take: 500 }),
      prisma.product.findMany({ where: { tenantId, deletedAt: null }, include: { metalDetails: true, stoneDetails: true }, take: MAX_EXPORT_ROWS }),
      prisma.user.findMany({ where: { tenantId, role: 'user', deletedAt: null }, select: { id: true, name: true, phone: true, email: true, panNumber: true, loyaltyPoints: true, outstandingBalance: true, createdAt: true }, take: MAX_EXPORT_ROWS }),
      prisma.vendor.findMany({ where: { tenantId }, take: MAX_EXPORT_ROWS }),
      prisma.pOSOrder.findMany({ where: { tenantId }, include: { items: true }, orderBy: { createdAt: 'desc' }, take: MAX_EXPORT_ROWS }),
      prisma.scheme.findMany({ where: { tenantId }, include: { installments: true }, orderBy: { createdAt: 'desc' }, take: MAX_EXPORT_ROWS }),
      prisma.creditMemo.findMany({ where: { tenantId }, orderBy: { createdAt: 'desc' }, take: MAX_EXPORT_ROWS }),
      prisma.accountingEntry.findMany({ where: { tenantId }, orderBy: { entryDate: 'desc' }, take: MAX_EXPORT_ROWS })
    ]);

  if (!tenant) throw ApiError.notFound('Tenant not found');
  return {
    exportedAt: new Date().toISOString(),
    exportMeta: { limitPerCollection: MAX_EXPORT_ROWS },
    tenant,
    branches,
    products,
    customers,
    vendors,
    posOrders,
    schemes,
    creditMemos,
    accountingEntries
  };
};

const createSupportTicket = async (tenantId, userId, { subject, priority = 'normal', message = '' }) => {
  if (!subject || !message) throw ApiError.badRequest('subject and message are required');
  return await prisma.supportTicket.create({
    data: {
      tenantId,
      createdById: userId,
      subject,
      priority,
      status: 'open',
      messages: [{ senderType: 'tenant', senderId: userId, message, timestamp: new Date().toISOString() }]
    }
  });
};

const listTenantSupportTickets = async (tenantId) => {
  return await prisma.supportTicket.findMany({
    where: { tenantId },
    orderBy: { createdAt: 'desc' }
  });
};

module.exports = {
  registerShopTenant,
  getTenantProfile,
  updateTenantProfile,
  getAuthorizedManagementApprovers,
  exportTenantData,
  createSupportTicket,
  listTenantSupportTickets
};
