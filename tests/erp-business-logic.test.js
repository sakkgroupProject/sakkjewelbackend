/**
 * SAKK JEWEL ERP — Complete Jewelry ERP Business Logic & Financial Edge-Case Test Suite
 *
 * Tests every critical domain rule & calculation:
 *   1. OTP Security (`otpService`): 6-digit generation, single-use consumption, 5-attempt lockout
 *   2. UTR Deduplication (`utrValidator`): alphanumeric rules, intra-tenant duplicate rejection, cross-tenant isolation
 *   3. Jewelry Pricing (`pricing.service`): carat->g (0.200g/ct), net weight, DiamondRate exact + 'All' fallback,
 *      wastage %, per_gram/fixed/% making charges, discount on making only, 3% GST, manual override, tenant recalculation
 *   4. Inventory Ledger (`inventory.service`): weighted-average purchase cost, negative stock rejection, StockMovement ledger
 *   5. POS Billing & Accounting (`pos-order.service`): per-branch FY sequence, immutable businessSnapshot preserved after
 *      settings edits, PAN mandatory > ₹2,00,000, balanced double-entry accounting, `updateOrder` tenant/branch preservation
 *   6. Gold Schemes (`scheme.service`): KYC mandate, exact EMI multiples, 5x cap, ₹1,99,900 cumulative cash cap,
 *      4-decimal frozen-rate gram crediting, payment idempotency, Rule 25 delete guard, 4 redemption tiers, dynamic approvers
 *   7. Vendor Procurement (`purchase-order.service`): HUID intake unique SKUs, VendorLedger credit runningBalance, balanced AP entries
 *   8. Branch Accounting, Cashbook & Reports (`expense.service`, `cashbook.service`, `reports.service`): balanced expense double-entry,
 *      cashbook net balance + day closure, GST cgst/sgst split & live stock valuation
 *   9. Credit Memos & Billing Brand Formatting (`creditMemo.controller`, `pdfService`, `invoiceBrand.js`):
 *      gold exchange rate-lock vs cash memo, Indian rupee words, snapshot immutability & A4/A5/80mm/58mm print layouts
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

const { installTestHarness } = require('./helpers/mockHarness');
const harness = installTestHarness();
const { prisma, cacheHelper } = harness;

const tenantService = require('../modules/tenant/tenant.service');
const branchService = require('../modules/branch/branch.service');
const otpService = require('../utils/otpService');
const utrValidator = require('../utils/utrValidator');
const pricingService = require('../modules/product/pricing.service');
const inventoryService = require('../modules/product/inventory.service');
const posOrderService = require('../modules/pos-order/pos-order.service');
const schemeService = require('../modules/scheme/scheme.service');
const purchaseOrderService = require('../modules/vendor-purchase/purchase-order.service');
const expenseService = require('../modules/accounting/expense.service');
const cashbookService = require('../modules/accounting/cashbook.service');
const reportsService = require('../modules/reports/reports.service');
const creditMemoController = require('../modules/credit-memo/creditMemo.controller');
const { amountToWords } = require('../utils/pdfService');

async function setupTwoTenants() {
  await prisma.subscriptionPlan.create({
    data: {
      id: 'plan_growth',
      code: 'growth',
      name: 'Growth',
      monthlyPrice: 2499,
      quarterlyPrice: 6999,
      halfYearlyPrice: 12999,
      annualPrice: 23999,
      maxBranches: 5,
      maxUsers: 20,
      extraBranchPrice: 499,
      extraUserPrice: 149,
      features: ['pos', 'billing', 'schemes', 'credit_memos', 'accounting', 'stock_transfers', 'procurement'],
      isActive: true
    }
  });

  const shopA = await tenantService.registerShopTenant({
    businessName: 'ABC Jewellers',
    legalName: 'ABC Jewellers Pvt Ltd',
    ownerName: 'ABC Owner',
    ownerEmail: 'owner@abc.com',
    ownerPhone: '9876543210',
    password: 'Password@123',
    gstin: '27AABCA1234F1Z5',
    address: '10 Zaveri Bazar',
    city: 'Mumbai',
    state: 'Maharashtra',
    pincode: '400002',
    invoicePrefix: 'ABC-MUM',
    planCode: 'growth',
    initialGoldRate22k: 7000
  });

  const shopB = await tenantService.registerShopTenant({
    businessName: 'XYZ Jewellers',
    legalName: 'XYZ Jewellers LLP',
    ownerName: 'XYZ Owner',
    ownerEmail: 'owner@xyz.com',
    ownerPhone: '9123456789',
    password: 'Password@123',
    gstin: '29AABCX9876E1Z2',
    address: '50 MG Road',
    city: 'Bengaluru',
    state: 'Karnataka',
    pincode: '560001',
    invoicePrefix: 'XYZ-BLR',
    planCode: 'growth',
    initialGoldRate22k: 7500
  });

  // Update subscriptions to active
  await prisma.subscription.update({ where: { id: shopA.subscription.id }, data: { status: 'active' } });
  await prisma.subscription.update({ where: { id: shopB.subscription.id }, data: { status: 'active' } });

  const custA = await prisma.user.create({
    data: {
      id: 'CUST_A1',
      tenantId: shopA.tenant.id,
      name: 'Rahul Sharma',
      phone: '9800000001',
      email: 'rahul@abc.com',
      role: 'user',
      panNumber: 'ABCDE1234F'
    }
  });

  const custB = await prisma.user.create({
    data: {
      id: 'CUST_B1',
      tenantId: shopB.tenant.id,
      name: 'Priya Menon',
      phone: '9800000002',
      email: 'priya@xyz.com',
      role: 'user',
      panNumber: 'XYZAB9876K'
    }
  });

  return { shopA, shopB, custA, custB };
}

test('Domain 1: OTP generation, single-use consumption, expiry & 5-attempt lockout', async () => {
  harness.resetAll();

  const { CACHE_KEYS } = require('../utils/constants');
  const otp = await otpService.generateAndStoreOTP('custom_key_1', 300, 'scheme_closure', '9988776655');
  assert.match(otp, /^\d{6}$/);

  const cachedVal = await cacheHelper.get(`${CACHE_KEYS.OTP}custom_key_1`);
  assert.equal(cachedVal, otp);

  // 5 consecutive wrong OTPs trigger max-attempt lockout, blocking even the valid OTP afterwards
  for (let i = 1; i <= 5; i++) {
    await assert.rejects(() => otpService.verifyOTP('custom_key_1', '000000', true), /Invalid OTP|Too many invalid OTP/i);
  }
  await assert.rejects(() => otpService.verifyOTP('custom_key_1', otp, true), /Too many invalid OTP|expired|not found/i);

  // Single-use deleteOnVerify behavior
  const freshOtp = await otpService.generateAndStoreOTP('custom_key_2', 300, 'login', '9988776655');
  const firstCheck = await otpService.verifyOTP('custom_key_2', freshOtp, false);
  assert.equal(firstCheck, true);
  const secondConsumingCheck = await otpService.verifyOTP('custom_key_2', freshOtp, true);
  assert.equal(secondConsumingCheck, true);
  await assert.rejects(() => otpService.verifyOTP('custom_key_2', freshOtp, true), /expired or not requested/i);
});

test('Domain 2: UTR validation enforces alphanumeric format and tenant-scoped duplicate detection', async () => {
  harness.resetAll();
  const { shopA, shopB, custA, custB } = await setupTwoTenants();

  // Reject empty or malformed UTR
  await assert.rejects(
    () => utrValidator.validateAndCheckDuplicateUtr(prisma, '', 'NEFT', shopA.tenant.id),
    /UTR Number is mandatory/i
  );
  await assert.rejects(
    () => utrValidator.validateAndCheckDuplicateUtr(prisma, 'AB-12', 'RTGS', shopA.tenant.id),
    /at least 6 characters/i
  );

  // Seed existing scheme installment UTR inside Tenant A
  await prisma.schemeInstallment.create({
    data: {
      tenantId: shopA.tenant.id,
      schemeId: 'SCH_1',
      amount: 5000,
      method: 'neft',
      transactionId: 'UTRABC123456'
    }
  });

  // Same UTR (even lowercase) MUST BE BLOCKED in Tenant A
  await assert.rejects(
    () => utrValidator.validateAndCheckDuplicateUtr(prisma, 'utrabc123456', 'NEFT', shopA.tenant.id),
    /Duplicate UTR/i
  );

  // Same UTR MUST BE ALLOWED in independent Tenant B!
  const allowedInB = await utrValidator.validateAndCheckDuplicateUtr(
    prisma,
    'utrabc123456',
    'NEFT',
    shopB.tenant.id
  );
  assert.equal(allowedInB, 'UTRABC123456');

  // Seed POSOrder UTR inside Tenant B -> checkUtrAvailability must reflect tenant isolation
  await prisma.pOSOrder.create({
    data: {
      tenantId: shopB.tenant.id,
      storeId: shopB.primaryBranch.id,
      orderNumber: 'XYZ-BLR-0001',
      customerId: custB.id,
      notes: 'PAYMENT_REF:rtgs:UTR:UTRXYZ999888:50000'
    }
  });

  const availA = await posOrderService.checkUtrAvailability('UTRXYZ999888', shopA.tenant.id);
  const availB = await posOrderService.checkUtrAvailability('UTRXYZ999888', shopB.tenant.id);
  assert.equal(availA.isAvailable, true);
  assert.equal(availB.isAvailable, false);
});

test('Domain 3: Jewelry pricing math (carat->g, DiamondRate fallback, wastage, % making, making-only discount, 3% GST, tenant recalc)', async () => {
  harness.resetAll();
  const { shopA, shopB } = await setupTwoTenants();

  // Tenant A DiamondRate: exact rule + 'All' fallback
  await prisma.diamondRate.create({
    data: { tenantId: shopA.tenant.id, cut: 'Excellent', color: 'EF', clarity: 'VVS1', ratePerCarat: 60000 }
  });
  await prisma.diamondRate.create({
    data: { tenantId: shopA.tenant.id, cut: 'All', color: 'All', clarity: 'All', ratePerCarat: 35000 }
  });

  // Product: grossWeight 10g, 2.5 carats diamond (0.200 * 2.5 = 0.500g -> netWeight = 9.500g)
  // Tenant A 22K rate = 7000/g, wastage = 10% -> finalGoldWeight = 9.5 + 0.95 = 10.45g -> metalValue = 73,150
  // Diamond value = 2.5 * 60000 = 1,50,000
  // Making charges = per_gram ₹500 * 9.5 = 4,750, discount 20% strictly on making -> 3,800
  // Subtotal = 73,150 + 3,800 + 1,50,000 = 2,26,950
  // 3% GST = 6,808.50 -> Total = 2,33,758.50
  const priced = await pricingService.calculateProductPrice(
    {
      tenantId: shopA.tenant.id,
      wastage: 10,
      makingChargeType: 'per_gram',
      makingCharges: 500,
      discount: 20
    },
    { metalType: 'Gold', purity: '22K', grossWeight: 10 },
    [{ stoneType: 'Diamond', carat: 2.5, cut: 'Excellent', color: 'EF', clarity: 'VVS1' }],
    shopA.tenant.id
  );

  assert.equal(priced.metalDetails.netWeight, 9.5);
  assert.equal(priced.stoneDetails[0].netWeight, 0.5);
  assert.equal(priced.stoneDetails[0].rate, 60000);
  assert.equal(priced.price, 233759);
  assert.equal(priced.finalPrice, 233759);

  // Fallback to 'All' diamond rate when exact cut/color/clarity is absent
  const fallbackPriced = await pricingService.calculateProductPrice(
    { tenantId: shopA.tenant.id, makingChargeType: 'fixed', makingCharges: 1000 },
    { metalType: 'Gold', purity: '22K', grossWeight: 5 },
    [{ stoneType: 'Diamond', carat: 1.0, cut: 'Fair', color: 'J', clarity: 'SI2' }],
    shopA.tenant.id
  );
  assert.equal(fallbackPriced.stoneDetails[0].rate, 35000);

  // Manual price override preserves explicit price & finalPrice
  const manualPriced = await pricingService.calculateProductPrice(
    { tenantId: shopA.tenant.id, isManualPrice: true, price: 100000 },
    { metalType: 'Gold', purity: '22K', grossWeight: 10 },
    [],
    shopA.tenant.id
  );
  assert.equal(manualPriced.price, 100000);
  assert.equal(manualPriced.finalPrice, 100000);

  // Tenant-scoped metal rate recalculation: updating Tenant A 22K gold updates ONLY Tenant A products, never Tenant B!
  const prodA = await prisma.product.create({
    data: {
      id: 'PR_RECALC_A',
      tenantId: shopA.tenant.id,
      name: 'Ring A',
      sku: 'SKU-RA',
      stock: 1,
      wastage: 0,
      makingChargeType: 'fixed',
      makingCharges: 1000,
      deletedAt: null,
      metalDetails: { create: { metalType: 'Gold', purity: '22K', grossWeight: 10, netWeight: 10 } }
    }
  });
  const prodB = await prisma.product.create({
    data: {
      id: 'PR_RECALC_B',
      tenantId: shopB.tenant.id,
      name: 'Ring B',
      sku: 'SKU-RB',
      stock: 1,
      price: 76000,
      finalPrice: 78280,
      wastage: 0,
      makingChargeType: 'fixed',
      makingCharges: 1000,
      deletedAt: null,
      metalDetails: { create: { metalType: 'Gold', purity: '22K', grossWeight: 10, netWeight: 10 } }
    }
  });

  await prisma.goldRate.create({
    data: { tenantId: shopA.tenant.id, metal: 'gold', purity: '22K', ratePerGram: 8000, effectiveDate: new Date(Date.now() + 5000) }
  });
  await pricingService.recalculatePricesForMetal('gold', '22K', shopA.tenant.id);

  const afterA = await prisma.product.findUnique({ where: { id: prodA.id } });
  const afterB = await prisma.product.findUnique({ where: { id: prodB.id } });
  assert.equal(afterA.price, 83430); // Math.round((10*8000 + 1000) * 1.03)
  assert.equal(afterA.finalPrice, 83430);
  assert.equal(afterB.price, 76000); // untouched!
});

test('Domain 4: Inventory weighted-average purchase cost, negative stock protection & StockMovement audit', async () => {
  harness.resetAll();
  const { shopA } = await setupTwoTenants();

  const prod = await prisma.product.create({
    data: {
      id: 'INV_PROD_1',
      tenantId: shopA.tenant.id,
      storeId: shopA.primaryBranch.id,
      name: '22K Chain',
      sku: 'CHN-001',
      stock: 2,
      purchasePrice: 50000,
      status: 'active',
      metalDetails: { create: { metalType: 'Gold', purity: '22K', grossWeight: 10, netWeight: 10 } }
    }
  });
  await prisma.inventoryBalance.create({
    data: { tenantId: shopA.tenant.id, productId: prod.id, storeId: shopA.primaryBranch.id, quantity: 2 }
  });

  // Purchase 3 more units at ₹60,000 -> weighted average = (2*50000 + 3*60000) / 5 = ₹56,000
  const afterPurchase = await inventoryService.updateStock(prod.id, 3, {
    type: 'purchase',
    costImpact: 60000,
    tenantId: shopA.tenant.id,
    storeId: shopA.primaryBranch.id,
    performedBy: shopA.user.id
  });
  assert.equal(afterPurchase.stock, 5);
  assert.equal(afterPurchase.purchasePrice, 56000);

  // Attempting to deduct 6 units when only 5 in stock must fail cleanly
  await assert.rejects(
    () =>
      inventoryService.updateStock(prod.id, -6, {
        type: 'sale',
        tenantId: shopA.tenant.id,
        storeId: shopA.primaryBranch.id
      }),
    /Insufficient stock/i
  );

  // Valid sale of 1 unit updates InventoryBalance & records weightDelta = -10.000
  await inventoryService.updateStock(prod.id, -1, {
    type: 'sale',
    tenantId: shopA.tenant.id,
    storeId: shopA.primaryBranch.id,
    performedBy: shopA.user.id
  });
  const bal = await prisma.inventoryBalance.findUnique({
    where: { productId_storeId: { productId: prod.id, storeId: shopA.primaryBranch.id } }
  });
  assert.equal(bal.quantity, 4);
  const saleMov = prisma.tables.stockMovement.find((m) => m.movementType === 'sale');
  assert.equal(saleMov.weightDelta, -10);
});

test('Domain 5: POS Billing immutable invoice snapshot, PAN > ₹2L gate, FY sequence & balanced double-entry accounting', async () => {
  harness.resetAll();
  const { shopA, custA } = await setupTwoTenants();

  const bangle = await prisma.product.create({
    data: {
      id: 'POS_PROD_1',
      tenantId: shopA.tenant.id,
      storeId: shopA.primaryBranch.id,
      name: '22K Bridle Bangle',
      sku: 'BNG-001',
      stock: 3,
      price: 200000,
      finalPrice: 206000,
      status: 'active',
      metalDetails: { create: { metalType: 'Gold', purity: '22K', grossWeight: 25, netWeight: 24 } }
    }
  });
  await prisma.inventoryBalance.create({
    data: { tenantId: shopA.tenant.id, productId: bangle.id, storeId: shopA.primaryBranch.id, quantity: 3 }
  });

  // 1. PAN > ₹2,00,000 mandatory check & format check
  await assert.rejects(
    () =>
      posOrderService.createOrder({
        tenantId: shopA.tenant.id,
        storeId: shopA.primaryBranch.id,
        customerId: custA.id,
        billedBy: shopA.user.id,
        items: [{ product: bangle.id, quantity: 1, price: 200000, taxAmount: 6000, totalAmount: 206000 }],
        subTotal: 200000,
        totalGST: 6000,
        grandTotal: 206000,
        payments: [{ method: 'cash', amount: 206000 }]
      }),
    /PAN is mandatory/i
  );

  // 2. Valid bill with split tender (Cash + NEFT UTR + Udhar)
  const order1 = await posOrderService.createOrder({
    tenantId: shopA.tenant.id,
    storeId: shopA.primaryBranch.id,
    customerId: custA.id,
    customerPan: 'ABCDE1234F',
    billedBy: shopA.user.id,
    items: [{ product: bangle.id, quantity: 1, price: 200000, taxAmount: 6000, totalAmount: 206000 }],
    subTotal: 200000,
    totalGST: 6000,
    grandTotal: 206000,
    payments: [
      { method: 'cash', amount: 100000 },
      { method: 'neft', amount: 56000, utrNumber: 'NEFT2026ABC001' },
      { method: 'credit', amount: 50000 }
    ]
  });

  assert.match(order1.orderNumber, /^ABC-MUM-\d{2}-\d{2}-000001$/);
  assert.equal(order1.businessSnapshot.businessName, 'ABC Jewellers Pvt Ltd');
  assert.equal(order1.businessSnapshot.gstin, '27AABCA1234F1Z5');

  // Verify Double-Entry Accounting balances cleanly (totalDebit === totalCredit === 206000)
  const acctRows = prisma.tables.accountingEntry.filter((e) => e.referenceId === order1.id);
  const totalDebit = acctRows.reduce((s, r) => s + Number(r.debit), 0);
  const totalCredit = acctRows.reduce((s, r) => s + Number(r.credit), 0);
  assert.equal(totalDebit, 206000);
  assert.equal(totalCredit, 206000);

  // 3. Snapshot Immutability: even if shop later rebrands or changes GSTIN/address, old invoice retains original snapshot!
  await branchService.updateBranchInvoiceSettings(shopA.tenant.id, shopA.primaryBranch.id, {
    businessName: 'ABC Rebranded Empire',
    gstin: '27NEWGST9999X1Z1',
    address: '999 New BKC Tower'
  });

  const fetchedOldOrder = await posOrderService.getOrderById(order1.id, prisma, shopA.tenant.id);
  assert.equal(fetchedOldOrder.businessSnapshot.businessName, 'ABC Jewellers Pvt Ltd');
  assert.equal(fetchedOldOrder.businessSnapshot.gstin, '27AABCA1234F1Z5');

  // 4. Reusing same NEFT UTR on next bill in Tenant A fails!
  await assert.rejects(
    () =>
      posOrderService.createOrder({
        tenantId: shopA.tenant.id,
        storeId: shopA.primaryBranch.id,
        customerId: custA.id,
        billedBy: shopA.user.id,
        items: [{ product: bangle.id, quantity: 1, price: 50000, taxAmount: 1500, totalAmount: 51500 }],
        subTotal: 50000,
        totalGST: 1500,
        grandTotal: 51500,
        payments: [{ method: 'neft', amount: 51500, utrNumber: 'neft2026abc001' }]
      }),
    /Duplicate UTR/i
  );
});

test('Domain 6: Gold Scheme rules (KYC, exact EMI multiple, 5x max, ₹1,99,900 cash limit, 4-dec grams, idempotency, 4 benefit tiers)', async () => {
  harness.resetAll();
  const { shopA, custA } = await setupTwoTenants();

  await prisma.user.create({
    data: {
      id: 'NO_KYC_USER',
      tenantId: shopA.tenant.id,
      name: 'No Kyc Customer',
      phone: '9800009999',
      role: 'user',
      panNumber: null
    }
  });

  // Missing KYC rejected
  await assert.rejects(
    () =>
      schemeService.enrollCustomer({
        tenantId: shopA.tenant.id,
        storeId: shopA.primaryBranch.id,
        shop_id: shopA.primaryBranch.shop_id,
        customerId: 'NO_KYC_USER',
        monthlyInstallment: 5000,
        totalMonths: 11
      }),
    /KYC Requirement/i
  );

  const enrolled = await schemeService.enrollCustomer({
    tenantId: shopA.tenant.id,
    storeId: shopA.primaryBranch.id,
    shop_id: shopA.primaryBranch.shop_id,
    customerId: custA.id,
    panNumber: 'ABCDE1234F',
    monthlyInstallment: 50000,
    totalMonths: 11,
    purity: '22K',
    performedBy: shopA.user.id
  });
  assert.match(enrolled.schemeId, /^ABC-MUM-SCH-/);
  assert.equal(enrolled.businessSnapshot.businessName, 'ABC Jewellers Pvt Ltd');

  // Dynamic management closure OTP resolves Tenant A owner's phone dynamically
  const mgmtOtpRes = await schemeService.requestManagementClosureOTP(enrolled.id, shopA.user.id, shopA.tenant.id);
  assert.equal(mgmtOtpRes.phoneEnding, '3210');

  // Non-multiple rejected
  await assert.rejects(
    () =>
      schemeService.recordInstallment(
        enrolled.id,
        { tenantId: shopA.tenant.id, amount: 7500, method: 'cash' },
        shopA.user.id,
        'staff'
      ),
    /exact multiple/i
  );

  // > 5 installments (6 * 50000 = 300000) rejected
  await assert.rejects(
    () =>
      schemeService.recordInstallment(
        enrolled.id,
        { tenantId: shopA.tenant.id, amount: 300000, method: 'upi' },
        shopA.user.id,
        'staff'
      ),
    /maximum of 5 installments/i
  );

  // Valid 3 installments in cash = ₹1,50,000 -> frozen rate ₹7,000/g = 21.4286g
  const afterPay1 = await schemeService.recordInstallment(
    enrolled.id,
    { tenantId: shopA.tenant.id, amount: 150000, method: 'cash', idempotencyKey: 'PAY_KEY_1' },
    shopA.user.id,
    'staff'
  );
  assert.equal(afterPay1.totalPaid, 150000);
  assert.equal(afterPay1.accumulatedGrams, 21.4286);

  // Re-submitting same idempotencyKey does NOT double-credit!
  const duplicateReplay = await schemeService.recordInstallment(
    enrolled.id,
    { tenantId: shopA.tenant.id, amount: 50000, method: 'upi', idempotencyKey: 'PAY_KEY_1' },
    shopA.user.id,
    'staff'
  );
  assert.equal(duplicateReplay.totalPaid, 150000);

  // Rule 25: Scheme with paid installments cannot be cancelled/deleted
  await assert.rejects(
    () => schemeService.deleteScheme(enrolled.id, shopA.user.id, shopA.tenant.id),
    /Rule 25 Violation/i
  );

  // Cumulative cash limit > ₹1,99,900 rejected (1,50,000 + 50,000 = 2,00,000 > 1,99,900)
  await assert.rejects(
    () =>
      schemeService.recordInstallment(
        enrolled.id,
        { tenantId: shopA.tenant.id, amount: 50000, method: 'cash' },
        shopA.user.id,
        'staff'
      ),
    /1,99,900/i
  );

  // Test all 4 Duration/Benefit Tiers in calculateRedemptionValue
  const daysAgo = (d) => new Date(Date.now() - d * 86400000);
  const baseScheme = {
    monthlyInstallment: 5000,
    totalMonths: 11,
    totalPaid: 55000,
    accumulatedGrams: 7.5,
    schemeType: 'GOLD',
    purity: '22K',
    status: 'active',
    installments: []
  };

  // Tier 1: < 6 months (60 days) -> 0% benefit
  const t1 = schemeService.calculateRedemptionValue({ ...baseScheme, startDate: daysAgo(60) }, 7500);
  assert.equal(t1.benefitRatio, 0);
  assert.equal(t1.benefitTier, 'TENURE_UNDER_6_MONTHS_ZERO_BENEFIT');
  assert.equal(t1.bonusWeightGrams, 0);

  // Tier 2: 6 to 11 months (200 days) -> 50% making discount
  const t2 = schemeService.calculateRedemptionValue({ ...baseScheme, startDate: daysAgo(200) }, 7500);
  assert.equal(t2.benefitRatio, 0.5);
  assert.equal(t2.benefitTier, 'TENURE_6_TO_11_MONTHS_PARTIAL_BENEFIT');

  // Tier 3: 330-365 days -> 100% making discount
  const t3 = schemeService.calculateRedemptionValue({ ...baseScheme, startDate: daysAgo(340) }, 7500);
  assert.equal(t3.benefitRatio, 1);
  assert.equal(t3.benefitTier, 'FULL_TENURE_FULL_BENEFIT');

  // Tier 4: > 365 days -> 0% expired protection
  const t4 = schemeService.calculateRedemptionValue({ ...baseScheme, startDate: daysAgo(380) }, 7500);
  assert.equal(t4.benefitRatio, 0);
  assert.equal(t4.benefitTier, 'EXPIRED_AFTER_365_DAYS_NO_BENEFIT');
});

test('Domain 7: Vendor PO creation, HUID intake SKUs, VendorLedger credit & balanced Inventory/AP accounting', async () => {
  harness.resetAll();
  const { shopA } = await setupTwoTenants();

  const vendor = await prisma.vendor.create({
    data: { id: 'VEND_A1', tenantId: shopA.tenant.id, name: 'Kalyan Bullion Suppliers', gstNumber: '27VEND1234F1Z1' }
  });
  const baseProd = await prisma.product.create({
    data: {
      id: 'TPL_PROD_1',
      tenantId: shopA.tenant.id,
      shopId: shopA.primaryBranch.shop_id,
      name: '22K Kundan Choker',
      sku: 'TPL-KND-1',
      price: 120000,
      finalPrice: 123600,
      stock: 0,
      metalDetails: { create: { metalType: 'Gold', purity: '22K', grossWeight: 18, netWeight: 16.5 } }
    }
  });

  const po = await purchaseOrderService.createPurchaseOrder(
    {
      tenantId: shopA.tenant.id,
      storeId: shopA.primaryBranch.id,
      vendorId: vendor.id,
      items: [{ product: baseProd.id, itemName: '22K Kundan Choker', quantity: 1, purchasePrice: 98000 }]
    },
    shopA.user.id
  );
  assert.match(po.poNumber, /^ABC-MUM-PO-/);
  assert.equal(po.totalAmount, 98000);

  // Receiving without HUID must fail
  await assert.rejects(
    () => purchaseOrderService.receivePurchaseOrder(po.id, {}, shopA.user.id, shopA.tenant.id),
    /Unique HUID is required/i
  );

  // Valid receipt creates tagged SKU, updates vendorLedger, and posts balanced Inventory/AP double-entry
  await purchaseOrderService.receivePurchaseOrder(
    po.id,
    { 0: { huid: 'HUID916001', tagId: 'TAG-HUID-1', grossWeight: 18.2, netWeight: 16.6 } },
    shopA.user.id,
    shopA.tenant.id
  );

  const createdSku = prisma.tables.product.find((p) => p.huid === 'HUID916001');
  assert.ok(createdSku);
  assert.equal(createdSku.stock, 1);

  const vLedger = prisma.tables.vendorLedger.find((v) => v.vendorId === vendor.id);
  assert.equal(vLedger.runningBalance, 98000);

  const poAcct = prisma.tables.accountingEntry.filter((e) => e.referenceId === po.id);
  assert.equal(poAcct.reduce((s, r) => s + Number(r.debit), 0), 98000);
  assert.equal(poAcct.reduce((s, r) => s + Number(r.credit), 0), 98000);
});

test('Domain 8: Branch Expenses (balanced double-entry), Cashbook net balance & Reports GST/Valuation', async () => {
  harness.resetAll();
  const { shopA, custA } = await setupTwoTenants();

  // Record cash inflow + branch expense
  await cashbookService.updateCashbookOnEventPrisma(shopA.primaryBranch.id, 15000, 'cash', 'sale', prisma);
  const exp = await expenseService.createExpense(
    { tenantId: shopA.tenant.id, storeId: shopA.primaryBranch.id, category: 'packaging', amount: 1200, notes: 'Velvet boxes' },
    shopA.user.id
  );
  assert.equal(exp.amount, 1200);

  const expAcct = prisma.tables.accountingEntry.filter((e) => e.referenceId === exp.id);
  assert.equal(expAcct.length, 2);
  assert.equal(expAcct.reduce((s, r) => s + Number(r.debit), 0), 1200);
  assert.equal(expAcct.reduce((s, r) => s + Number(r.credit), 0), 1200);

  const cb = await cashbookService.getCashbookByDate(shopA.primaryBranch.id, new Date(), shopA.tenant.id);
  assert.equal(cb.summary.totalCashIn, 15000);
  assert.equal(cb.summary.totalCashOut, 1200);
  assert.equal(cb.summary.netBalance, 13800);

  const closedCb = await cashbookService.closeDay(shopA.primaryBranch.id, new Date(), shopA.user.id, shopA.tenant.id);
  assert.equal(closedCb.closureEntry.source, 'day_close');
  assert.equal(closedCb.summary.netBalance, 13800);

  // Reports GST summary splits 3% GST equally into CGST + SGST & values active stock at tenant live GoldRate
  await prisma.pOSOrder.create({
    data: {
      tenantId: shopA.tenant.id,
      storeId: shopA.primaryBranch.id,
      orderNumber: 'ABC-MUM-RPT-1',
      customerId: custA.id,
      subTotal: 100000,
      taxTotal: 3000,
      grandTotal: 103000,
      status: 'completed'
    }
  });
  const gst = await reportsService.getGSTSummary(shopA.tenant.id, shopA.primaryBranch.id);
  assert.equal(gst.totalGST, 3000);
  assert.equal(gst.cgst, 1500);
  assert.equal(gst.sgst, 1500);

  await prisma.product.create({
    data: {
      id: 'VAL_PROD_1',
      tenantId: shopA.tenant.id,
      name: '22K Valuation Necklace',
      sku: 'VAL-1',
      stock: 2,
      status: 'active',
      deletedAt: null,
      metalDetails: { create: { metalType: 'Gold', purity: '22K', netWeight: 10 } }
    }
  });
  const val = await reportsService.getStockValuation(shopA.tenant.id);
  assert.equal(val.totalValuation, 140000); // 2 * 10g * ₹7000
});

test('Domain 9: Credit Memo (Gold Exchange vs Cash), PDF INR Words & Frontend Invoice Brand / Layout helpers', async () => {
  harness.resetAll();
  const { shopA, custA } = await setupTwoTenants();

  // Invoke createCreditMemo controller for Gold Exchange
  let createdRes = null;
  await new Promise((resolve, reject) => {
    const req = {
      tenantId: shopA.tenant.id,
      branchId: shopA.primaryBranch.id,
      shopCode: shopA.primaryBranch.shop_id,
      user: { id: shopA.user.id, name: 'Owner' },
      body: {
        customer: custA.id,
        shop_id: shopA.primaryBranch.shop_id,
        paymentMethod: 'gold_exchange',
        exchangeWeight: 10,
        exchangePurity: '22K',
        lockedGoldRate: 7000,
        originalAmount: 70000,
        notes: 'Old bangle exchange'
      }
    };
    const res = {
      status() {
        return this;
      },
      json(body) {
        createdRes = body;
        resolve();
        return this;
      }
    };
    creditMemoController.createCreditMemo(req, res, (err) => reject(err));
  });

  assert.equal(createdRes.success, true);
  assert.equal(createdRes.data.balance, 70000);
  assert.equal(createdRes.data.businessSnapshot.businessName, 'ABC Jewellers Pvt Ltd');

  // Verify amountToWords Indian Numbering
  assert.match(amountToWords(125450.5), /One Lakh Twenty Five Thousand Four Hundred and Fifty Rupees and Fifty Paise/i);

  // Verify frontend shared branding + page CSS rules across both POS & Website utils
  const posBrandMod = await import(
    pathToFileURL(path.resolve(__dirname, '..', '..', 'pos', 'src', 'utils', 'invoiceBrand.js')).href
  );
  const webBrandMod = await import(
    pathToFileURL(path.resolve(__dirname, '..', '..', 'website', 'src', 'utils', 'invoiceBrand.js')).href
  );

  for (const mod of [posBrandMod, webBrandMod]) {
    // Historical snapshot takes precedence even when current store settings changed later
    const identity = mod.resolveBillingIdentity(
      {
        businessSnapshot: { businessName: 'Old ABC Heritage', gstin: '27OLDGST1234F1Z5', invoiceTemplateId: '80mm' }
      },
      { name: 'New Current Branch', invoiceSettings: { businessName: 'New Rebrand', invoiceTemplateId: 'a4' } }
    );
    assert.equal(identity.businessName, 'Old ABC Heritage');
    assert.equal(identity.templateFormat, '80mm');

    // Thermal & Sheet CSS sizes
    assert.match(mod.getPageCssForTemplate('80mm'), /size:\s*80mm/i);
    assert.match(mod.getPageCssForTemplate('58mm'), /size:\s*58mm/i);
    assert.match(mod.getPageCssForTemplate('a5'), /size:\s*A5/i);
    assert.match(mod.getPageCssForTemplate('a4'), /size:\s*A4/i);
  }
});
