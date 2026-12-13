require('dotenv').config();
const prisma = require('../config/prisma');
const { hashPassword } = require('../utils/hash');
const { PERMISSIONS, ROLE_PERMISSIONS, USER_ROLES } = require('../utils/constants');
const logger = require('../utils/logger');

const FEATURE_MODULES = [
  { code: 'pos', name: 'POS Counter Billing', category: 'core', isCore: true, description: 'Counter sales, barcode scan, split payments' },
  { code: 'billing', name: 'GST Invoice & Receipts', category: 'core', isCore: true, description: 'A4/A5/80mm/58mm snapshot tax invoices' },
  { code: 'inventory', name: 'Jewellery Inventory', category: 'core', isCore: true, description: 'Gross/net/stone weight, HUID, purity tracking' },
  { code: 'customers', name: 'Customer CRM & Udhar', category: 'core', isCore: true, description: 'Customer profiles, ledgers, loyalty' },
  { code: 'schemes', name: 'Gold & Diamond Schemes', category: 'addon', isCore: false, description: '11-month schemes, passbooks, dual-OTP redemption' },
  { code: 'credit_memos', name: 'Rate-Locked Advances & Exchanges', category: 'addon', isCore: false, description: 'Advance deposits and old-gold exchange vouchers' },
  { code: 'repairs', name: 'Workshop & Repairs', category: 'addon', isCore: false, description: 'Customer and internal stock repair tracking' },
  { code: 'gold_bar_sales', name: 'Bullion & Gold Bar Sales', category: 'addon', isCore: false, description: '24K/99.9/99.5 bullion billing with PAN rules' },
  { code: 'imitation_sales', name: 'Imitation Jewellery Sales', category: 'addon', isCore: false, description: 'Dedicated imitation billing & orders' },
  { code: 'procurement', name: 'Vendors & Purchase Orders', category: 'addon', isCore: false, description: 'Supplier ledgers, POs, HUID intake' },
  { code: 'accounting', name: 'Cashbook, Expenses & Double-Entry', category: 'addon', isCore: false, description: 'Branch cashbooks, expenses, journals' },
  { code: 'multi_branch', name: 'Multi-Branch Operations', category: 'addon', isCore: false, description: 'Manage multiple branches under one business' },
  { code: 'stock_transfers', name: 'Inter-Branch Stock Transfers', category: 'addon', isCore: false, description: 'Request, dispatch, and receive stock across branches' },
  { code: 'reports_advanced', name: 'Advanced & Multi-Branch Reports', category: 'analytics', isCore: false, description: 'Consolidated branch P&L, GST, stock valuation' },
  { code: 'api_integration', name: 'External API & Webhooks', category: 'integration', isCore: false, description: 'API access and payment webhooks' }
];

const PLANS = [
  {
    code: 'starter',
    name: 'Starter',
    description: 'For single-branch boutique jewellers starting digital ERP & GST billing.',
    monthlyPrice: 1499,
    quarterlyPrice: 4199,
    halfYearlyPrice: 7999,
    annualPrice: 14999,
    trialDays: 14,
    maxBranches: 1,
    maxUsers: 5,
    maxProducts: 2000,
    extraBranchPrice: 999,
    extraUserPrice: 199,
    sortOrder: 1,
    features: ['pos', 'billing', 'inventory', 'customers', 'credit_memos', 'repairs', 'gold_bar_sales', 'imitation_sales']
  },
  {
    code: 'growth',
    name: 'Growth',
    description: 'For growing multi-branch jewellery showrooms with schemes, procurement & transfers.',
    monthlyPrice: 3499,
    quarterlyPrice: 9999,
    halfYearlyPrice: 18999,
    annualPrice: 34999,
    trialDays: 14,
    maxBranches: 3,
    maxUsers: 25,
    maxProducts: 25000,
    extraBranchPrice: 799,
    extraUserPrice: 149,
    sortOrder: 2,
    features: [
      'pos', 'billing', 'inventory', 'customers', 'schemes', 'credit_memos', 'repairs',
      'gold_bar_sales', 'imitation_sales', 'procurement', 'accounting',
      'multi_branch', 'stock_transfers', 'reports_advanced'
    ]
  },
  {
    code: 'enterprise',
    name: 'Enterprise',
    description: 'For established jewellery chains with custom branch limits, full ERP & priority support.',
    monthlyPrice: 7999,
    quarterlyPrice: 22999,
    halfYearlyPrice: 43999,
    annualPrice: 79999,
    trialDays: 30,
    maxBranches: 25,
    maxUsers: 200,
    maxProducts: -1,
    extraBranchPrice: 499,
    extraUserPrice: 99,
    sortOrder: 3,
    features: FEATURE_MODULES.map(f => f.code)
  }
];

async function seedTenantDemo(planId, tenantInput) {
  const existing = await prisma.tenant.findUnique({ where: { slug: tenantInput.slug } });
  if (existing) return existing;

  const tenant = await prisma.tenant.create({
    data: {
      code: tenantInput.code,
      businessName: tenantInput.businessName,
      legalName: tenantInput.legalName,
      slug: tenantInput.slug,
      ownerName: tenantInput.ownerName,
      ownerPhone: tenantInput.ownerPhone,
      ownerEmail: tenantInput.ownerEmail,
      address: tenantInput.address,
      city: tenantInput.city,
      state: tenantInput.state,
      pincode: tenantInput.pincode,
      gstin: tenantInput.gstin,
      pan: tenantInput.pan,
      cin: tenantInput.cin,
      status: 'active'
    }
  });

  await prisma.tenantSetting.create({
    data: { tenantId: tenant.id }
  });

  const periodEnd = new Date();
  periodEnd.setFullYear(periodEnd.getFullYear() + 1);
  await prisma.subscription.create({
    data: {
      tenantId: tenant.id,
      planId,
      billingCycle: 'annual',
      status: 'active',
      currentPeriodEnd: periodEnd
    }
  });

  const hashedOwnerPassword = await hashPassword('Owner@1234');
  const ownerUser = await prisma.user.create({
    data: {
      tenantId: tenant.id,
      name: tenantInput.ownerName,
      phone: tenantInput.ownerPhone,
      email: tenantInput.ownerEmail,
      password: hashedOwnerPassword,
      role: USER_ROLES.BUSINESS_OWNER || 'business_owner',
      isActive: true,
      isPhoneVerified: true,
      isEmailVerified: true
    }
  });

  const branchIds = [];
  for (let i = 0; i < tenantInput.branches.length; i++) {
    const b = tenantInput.branches[i];
    const store = await prisma.store.create({
      data: {
        tenantId: tenant.id,
        name: b.name,
        shop_id: b.shop_id,
        isPrimary: i === 0,
        address: b.address,
        city: b.city,
        state: b.state,
        stateCode: b.stateCode,
        placeOfSupply: `${b.city}, ${b.state}`,
        pincode: b.pincode,
        phone: b.phone,
        email: b.email,
        gstin: b.gstin || tenantInput.gstin,
        pan: tenantInput.pan,
        cin: tenantInput.cin,
        managerId: ownerUser.id
      }
    });
    branchIds.push(store.id);

    await prisma.branchInvoiceSettings.create({
      data: {
        tenantId: tenant.id,
        storeId: store.id,
        businessName: tenantInput.legalName || tenantInput.businessName,
        displayName: `${tenantInput.businessName} — ${b.name}`,
        address: b.address,
        city: b.city,
        state: b.state,
        pincode: b.pincode,
        phone: b.phone,
        email: b.email || tenantInput.ownerEmail,
        gstin: b.gstin || tenantInput.gstin,
        pan: tenantInput.pan,
        cin: tenantInput.cin,
        stateCode: b.stateCode,
        placeOfSupply: `${b.city}, ${b.state}`,
        invoicePrefix: b.invoicePrefix,
        invoiceFooter: `Thank you for shopping with ${tenantInput.businessName}. Powered by SAKK JEWEL ERP.`,
        termsConditions: '1. Goods once sold cannot be returned without original invoice.\n2. Subject to local jurisdiction.',
        invoiceTemplateId: 'a4'
      }
    });
  }

  await prisma.tenantMembership.create({
    data: {
      tenantId: tenant.id,
      userId: ownerUser.id,
      roleCode: 'business_owner',
      primaryBranchId: branchIds[0],
      authorizedBranchIds: branchIds,
      canAccessAllBranches: true,
      canApproveManagementOtp: true,
      isActive: true
    }
  });

  // Seed default 22K/24K/18K/14K gold rates for tenant
  const base22k = 7200;
  const derivedRates = [
    { purity: '22K', ratePerGram: base22k },
    { purity: '24K', ratePerGram: Math.round((base22k * 24) / 22) },
    { purity: '18K', ratePerGram: Math.round((base22k * 18) / 22) },
    { purity: '14K', ratePerGram: Math.round((base22k * 14) / 22) },
    { purity: '99.9', ratePerGram: Math.round(((base22k * 24) / 22) * 0.999) },
    { purity: '99.5', ratePerGram: Math.round(((base22k * 24) / 22) * 0.995) }
  ];
  for (const r of derivedRates) {
    await prisma.goldRate.create({
      data: { tenantId: tenant.id, metal: 'gold', purity: r.purity, ratePerGram: r.ratePerGram }
    });
    await prisma.schemeGoldRate.create({
      data: { tenantId: tenant.id, metal: 'gold', purity: r.purity, ratePerGram: r.ratePerGram }
    });
  }

  return tenant;
}

async function main() {
  logger.info('Seeding SAKK JEWEL ERP platform & demo tenants...');

  for (const mod of FEATURE_MODULES) {
    await prisma.featureModule.upsert({
      where: { code: mod.code },
      update: mod,
      create: mod
    });
  }

  const planMap = {};
  for (const plan of PLANS) {
    const saved = await prisma.subscriptionPlan.upsert({
      where: { code: plan.code },
      update: plan,
      create: plan
    });
    planMap[plan.code] = saved;
  }

  const platformEmail = process.env.PLATFORM_ADMIN_EMAIL || 'superadmin@sakkjewelerp.com';
  const existingPlatformAdmin = await prisma.platformUser.findUnique({ where: { email: platformEmail } });
  if (!existingPlatformAdmin) {
    await prisma.platformUser.create({
      data: {
        email: platformEmail,
        phone: '9999900001',
        name: 'SAKK JEWEL ERP Super Admin',
        password: await hashPassword(process.env.PLATFORM_ADMIN_PASSWORD || 'Platform@1234'),
        role: 'platform_super_admin',
        isActive: true
      }
    });
  }

  await seedTenantDemo(planMap.growth.id, {
    code: 'TEN-001',
    businessName: 'ABC Jewellers',
    legalName: 'ABC Jewellers Pvt. Ltd.',
    slug: 'abc-jewellers',
    ownerName: 'Rajesh Verma',
    ownerPhone: '9800000001',
    ownerEmail: 'owner@abcjewellers.example.com',
    address: '101 Zaveri Bazaar, Kalbadevi',
    city: 'Mumbai',
    state: 'Maharashtra',
    pincode: '400002',
    gstin: '27AABCA1234F1Z5',
    pan: 'AABCA1234F',
    cin: 'U32119MH2020PTC100001',
    branches: [
      {
        name: 'Main Branch — Mumbai',
        shop_id: 'ABC-MUM-01',
        address: '101 Zaveri Bazaar, Kalbadevi, Mumbai',
        city: 'Mumbai',
        state: 'Maharashtra',
        stateCode: '27',
        pincode: '400002',
        phone: '9800000011',
        email: 'mumbai@abcjewellers.example.com',
        invoicePrefix: 'ABC-MUM'
      },
      {
        name: 'Pune Showroom',
        shop_id: 'ABC-PUN-02',
        address: '45 Laxmi Road, Sadashiv Peth, Pune',
        city: 'Pune',
        state: 'Maharashtra',
        stateCode: '27',
        pincode: '411030',
        phone: '9800000012',
        email: 'pune@abcjewellers.example.com',
        invoicePrefix: 'ABC-PUN'
      }
    ]
  });

  await seedTenantDemo(planMap.growth.id, {
    code: 'TEN-002',
    businessName: 'XYZ Jewellers',
    legalName: 'XYZ Ornaments LLP',
    slug: 'xyz-jewellers',
    ownerName: 'Meera Kapoor',
    ownerPhone: '9800000002',
    ownerEmail: 'owner@xyzjewellers.example.com',
    address: '22 Karol Bagh Market',
    city: 'New Delhi',
    state: 'Delhi',
    pincode: '110005',
    gstin: '07AAAFX9876K1Z2',
    pan: 'AAAFX9876K',
    cin: 'AAX-9876',
    branches: [
      {
        name: 'Karol Bagh Flagship',
        shop_id: 'XYZ-DEL-01',
        address: '22 Bank Street, Karol Bagh, New Delhi',
        city: 'New Delhi',
        state: 'Delhi',
        stateCode: '07',
        pincode: '110005',
        phone: '9800000021',
        email: 'delhi@xyzjewellers.example.com',
        invoicePrefix: 'XYZ-DEL'
      },
      {
        name: 'Jaipur Heritage Branch',
        shop_id: 'XYZ-JAI-02',
        address: '88 Johari Bazaar, Jaipur',
        city: 'Jaipur',
        state: 'Rajasthan',
        stateCode: '08',
        pincode: '302003',
        phone: '9800000022',
        email: 'jaipur@xyzjewellers.example.com',
        gstin: '08AAAFX9876K1Z9',
        invoicePrefix: 'XYZ-JAI'
      }
    ]
  });

  logger.info('SAKK JEWEL ERP seed completed successfully.');
}

main()
  .catch((err) => {
    logger.error('Seed failed:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
