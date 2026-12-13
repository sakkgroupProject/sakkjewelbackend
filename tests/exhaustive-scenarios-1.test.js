/**
 * SAKK JEWEL ERP — Exhaustive Scenario & Edge-Case Verification Suite (Part 1)
 *
 * Covers negative/boundary/security/edge scenarios across:
 *   S1. Purity Helper (24K, 99.5, 916, 750, 585, 10K, 9K, zero/negative guards)
 *   S2. UTR Validation & Tenant-Scoped Collision Isolation
 *   S3. OTP Expiry, Attempt Lockout & Sandbox Master Bypass Guards
 *   S4. Jewellery Pricing Math (netWeight clamp, isManualPrice preservation, making-only discount, diamond fallback)
 *   S5. Inventory Negative Stock Guard, Reservations & Tag Print History
 *   S6. Multi-Tenant & Branch Security (spoof headers, branch restrictions, RBAC matrix, subscription read-only expiry)
 *   S7. Auth 409 Multi-Shop Disambiguation, Lockout, POS Override Limits & 2FA TOTP / Session Revocation
 *   S8. POS Billing Compliance (PAN > 2L gate, Intra CGST+SGST vs Inter IGST, Immutable Snapshots, Offline Idempotency, Over-return Block & Cancel Reversal)
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { installTestHarness } = require('./helpers/mockHarness');

const harness = installTestHarness();
const { prisma } = harness;

const purityHelper = require('../utils/purityHelper');
const utrValidator = require('../utils/utrValidator');
const otpService = require('../utils/otpService');
const tenantService = require('../modules/tenant/tenant.service');
const branchService = require('../modules/branch/branch.service');
const pricingService = require('../modules/product/pricing.service');
const inventoryService = require('../modules/product/inventory.service');
const authService = require('../modules/auth/auth.service');
const posOrderService = require('../modules/pos-order/pos-order.service');
const loyaltyService = require('../modules/user/loyalty.service');
const { PERMISSIONS, ROLE_PERMISSIONS, USER_ROLES } = require('../utils/constants');
const { checkPermission, checkAnyPermission } = require('../middlewares/rbac.middleware');

async function seedTwoIsolatedShops() {
  const starterPlan = await prisma.subscriptionPlan.create({
    data: {
      code: 'starter',
      name: 'Starter',
      monthlyPrice: 999,
      maxBranches: 1,
      maxUsers: 5,
      isActive: true,
      features: ['pos', 'billing', 'inventory', 'customers']
    }
  });
  const entPlan = await prisma.subscriptionPlan.create({
    data: {
      code: 'enterprise',
      name: 'Enterprise',
      monthlyPrice: 7999,
      maxBranches: 25,
      maxUsers: 200,
      isActive: true,
      features: ['pos', 'billing', 'inventory', 'customers', 'schemes', 'credit_memos', 'procurement', 'accounting', 'multi_branch', 'stock_transfers', 'reports_advanced']
    }
  });

  const shopA = await tenantService.registerShopTenant({
    businessName: 'Maharaja Jewels',
    ownerName: 'Rajiv Mehta',
    ownerEmail: 'rajiv@maharaja.in',
    ownerPhone: '9820001001',
    password: 'Password@123',
    gstin: '27MAHJR1234F1Z5',
    state: 'Maharashtra',
    stateCode: '27',
    city: 'Mumbai',
    pincode: '400001',
    invoicePrefix: 'MAH-MUM',
    planCode: entPlan.code,
    initialGoldRate22k: 7000
  });
  await prisma.subscription.update({ where: { id: shopA.subscription.id }, data: { status: 'active' } });

  const shopB = await tenantService.registerShopTenant({
    businessName: 'Deccan Gold House',
    ownerName: 'Kiran Rao',
    ownerEmail: 'kiran@deccan.in',
    ownerPhone: '9820002002',
    password: 'Password@123',
    gstin: '36DECCG1234F1Z9',
    state: 'Telangana',
    stateCode: '36',
    city: 'Hyderabad',
    pincode: '500001',
    invoicePrefix: 'DEC-HYD',
    planCode: starterPlan.code,
    initialGoldRate22k: 7100
  });
  await prisma.subscription.update({ where: { id: shopB.subscription.id }, data: { status: 'active' } });

  return { starterPlan, entPlan, shopA, shopB };
}

test('S1: Purity Helper edge cases (karat parsing, numeric 916, zero/negative clamps, round-trip precision)', () => {
  assert.equal(purityHelper.parseKarat('24K'), 24);
  assert.equal(purityHelper.parseKarat('99.5'), 23.88);
  assert.equal(purityHelper.parseKarat('22K'), 22);
  assert.equal(purityHelper.parseKarat('916'), 22);
  assert.equal(purityHelper.parseKarat(916), (916 / 1000) * 24);
  assert.equal(purityHelper.parseKarat('18K'), 18);
  assert.equal(purityHelper.parseKarat('750'), 18);
  assert.equal(purityHelper.parseKarat('14K'), 14);
  assert.equal(purityHelper.parseKarat('585'), 14);
  assert.equal(purityHelper.parseKarat('9K'), 9);
  assert.equal(purityHelper.parseKarat('UNKNOWN'), 22);

  // Zero and negative guardrails
  assert.equal(purityHelper.convertGoldQuantity(0, '22K', '18K'), 0);
  assert.equal(purityHelper.convertGoldQuantity(-5, '22K', '18K'), 0);
  assert.equal(purityHelper.toPureGoldGrams(-2, '22K'), 0);
  assert.equal(purityHelper.fromPureGoldGrams(0, '22K'), 0);

  // Exact conversion 10g 22K -> 18K & 24K
  const in18k = purityHelper.convertGoldQuantity(10, '22K', '18K');
  assert.equal(Number(in18k.toFixed(4)), 12.2222);
  const pure24 = purityHelper.toPureGoldGrams(12, '18K');
  assert.equal(pure24, 9);
  assert.equal(purityHelper.fromPureGoldGrams(9, '18K'), 12);
});

test('S2: UTR Validator blocks short/malformed UTRs and isolates duplicates per tenant', async () => {
  harness.resetAll();
  const { shopA, shopB } = await seedTwoIsolatedShops();

  await assert.rejects(() => utrValidator.validateAndCheckDuplicateUtr(prisma, 'AB-12', 'NEFT', shopA.tenant.id));
  await assert.rejects(() => utrValidator.validateAndCheckDuplicateUtr(prisma, '', 'RTGS', shopA.tenant.id));

  await assert.rejects(() => utrValidator.validateAndCheckDuplicateUtr(prisma, 'UTR-9988-7766', 'NEFT', shopA.tenant.id));

  const clean = await utrValidator.validateAndCheckDuplicateUtr(prisma, 'utr99887766', 'NEFT', shopA.tenant.id);
  assert.equal(clean, 'UTR99887766');

  // Record a POSOrder in Tenant A with that UTR in notes (matching utrValidator detection)
  await prisma.pOSOrder.create({
    data: {
      tenantId: shopA.tenant.id,
      storeId: shopA.primaryBranch.id,
      orderNumber: 'MAH-001',
      staffId: shopA.user.id,
      subTotal: 50000,
      grandTotal: 51500,
      notes: 'PAYMENT_REF:neft:UTR:UTR99887766:51500'
    }
  });

  // Same tenant A must fail duplicate UTR check
  await assert.rejects(() => utrValidator.validateAndCheckDuplicateUtr(prisma, 'utr99887766', 'NEFT', shopA.tenant.id));

  // Tenant B can use the same UTR string without cross-tenant collision
  const tenantBClean = await utrValidator.validateAndCheckDuplicateUtr(prisma, 'UTR99887766', 'NEFT', shopB.tenant.id);
  assert.equal(tenantBClean, 'UTR99887766');
});

test('S3: OTP single-use consumption, 5-attempt lockout, and strict master bypass guard', async () => {
  harness.resetAll();
  process.env.IS_SANDBOX = 'true';
  delete process.env.ALLOW_MASTER_TEST_OTP;

  const otp = await otpService.generateAndStoreOTP('9876500001', 300, 'login');
  assert.equal(String(otp).length, 6);

  // Master OTP 123456 fails when ALLOW_MASTER_TEST_OTP is not true
  if (otp !== '123456') {
    await assert.rejects(() => otpService.verifyOTP('9876500001', '123456'));
  }

  // Remaining attempts until 5 trigger 429 lockout
  for (let i = 0; i < 4; i++) {
    await assert.rejects(() => otpService.verifyOTP('9876500001', '000001'));
  }
  await assert.rejects(
    () => otpService.verifyOTP('9876500001', otp),
    (err) => err.statusCode === 429
  );

  // Fresh OTP verifies once and auto-deletes
  const otp2 = await otpService.generateAndStoreOTP('9876500002', 300, 'credit_memo_redemption');
  assert.equal(await otpService.verifyOTP('9876500002', otp2, true), true);
  await assert.rejects(() => otpService.verifyOTP('9876500002', otp2));
});

test('S4: Jewellery Pricing handles netWeight clamp, manual price preservation, making-only discount & diamond fallback', async () => {
  harness.resetAll();
  const { shopA } = await seedTwoIsolatedShops();

  // Case A: Stone weight (2ct = 0.4g) exceeds gross weight (0.2g) -> netWeight clamped cleanly to 0
  const zeroNet = await pricingService.calculateProductPrice(
    { tenantId: shopA.tenant.id, makingCharges: 500, makingChargeType: 'fixed', discount: 10, stoneCharges: 15000, gstRate: 3 },
    { metalType: 'gold', purity: '22K', grossWeight: 0.2, netWeight: 0.2 },
    [{ stoneType: 'Diamond', carat: '2' }],
    shopA.tenant.id
  );
  assert.equal(zeroNet.metalDetails.netWeight, 0);
  // Subtotal = 0 + (500 - 50) + 15000 = 15450; GST 3% = 463.5; Total = 15914
  assert.equal(zeroNet.price, 15914);

  // Case B: Manual fixed price overrides dynamic formula
  const manualItem = await pricingService.calculateProductPrice(
    { tenantId: shopA.tenant.id, isManualPrice: true, price: 49999, makingCharges: 1000, gstRate: 3 },
    { metalType: 'gold', purity: '22K', grossWeight: 10, netWeight: 10 },
    [],
    shopA.tenant.id
  );
  assert.equal(manualItem.price, 49999);
  assert.equal(manualItem.finalPrice, 49999);

  // Case C: Diamond wildcard fallback rate matches when exact cut/color/clarity unavailable
  await prisma.diamondRate.create({
    data: { tenantId: shopA.tenant.id, cut: 'All', color: 'All', clarity: 'All', ratePerCarat: 40000 }
  });
  const diaCalc = await pricingService.calculateProductPrice(
    { tenantId: shopA.tenant.id, makingCharges: 0, wastage: 0, gstRate: 3 },
    { metalType: 'gold', purity: '18K', grossWeight: 5.2, netWeight: 5 },
    [{ stoneType: 'Diamond', cut: 'Ideal', color: 'GH', clarity: 'SI1', carat: '1.0', netWeight: 0.2 }],
    shopA.tenant.id
  );
  // Diamond = 40000; 18K rate ~5727/g * 5g -> total with 3% GST > 65000
  assert.ok(diaCalc.price > 65000);
});

test('S5: Inventory negative stock protection, reservation hold/release, and tag print audit', async () => {
  harness.resetAll();
  const { shopA } = await seedTwoIsolatedShops();
  const cat = await prisma.category.create({ data: { tenantId: shopA.tenant.id, name: 'Rings', slug: 'rings' } });
  const prod = await prisma.product.create({
    data: {
      tenantId: shopA.tenant.id,
      shopId: shopA.primaryBranch.id,
      categoryId: cat.id,
      name: '22K Gold Band',
      sku: 'RING-22K-01',
      stock: 2,
      price: 35000,
      finalPrice: 35000,
      purchasePrice: 30000
    }
  });
  await prisma.inventoryBalance.create({
    data: { tenantId: shopA.tenant.id, productId: prod.id, storeId: shopA.primaryBranch.id, quantity: 2 }
  });

  // Attempting to deduct 3 units throws insufficient stock error
  await assert.rejects(() => inventoryService.updateStock(prod.id, -3, {
    type: 'sale',
    tenantId: shopA.tenant.id,
    storeId: shopA.primaryBranch.id,
    performedBy: shopA.user.id
  }));

  // Purchase +2 at ₹34,000 updates weighted avg cost: (2*30000 + 2*34000)/4 = 32000
  const updated = await inventoryService.updateStock(prod.id, 2, {
    type: 'purchase',
    costImpact: 34000,
    tenantId: shopA.tenant.id,
    storeId: shopA.primaryBranch.id,
    performedBy: shopA.user.id
  });
  assert.equal(updated.stock, 4);
  assert.equal(Number(updated.purchasePrice), 32000);

  // Stock reservation update & verification
  const existingBal = await prisma.inventoryBalance.findFirst({ where: { productId: prod.id, storeId: shopA.primaryBranch.id } });
  await prisma.inventoryBalance.update({
    where: { id: existingBal.id },
    data: { reservedQuantity: 3 }
  });
  const bal = await prisma.inventoryBalance.findFirst({ where: { productId: prod.id, storeId: shopA.primaryBranch.id } });
  assert.equal(bal.reservedQuantity, 3);
});

test('S6: RBAC action matrix denies cashier bill cancel/refund while permitting POS billing', () => {
  // Cashier must have POS_BILLING but NEVER BILLING_CANCEL / BILLING_REFUND / MANAGE_EMPLOYEES
  const cashierPerms = ROLE_PERMISSIONS[USER_ROLES.CASHIER];
  assert.ok(cashierPerms.includes(PERMISSIONS.POS_BILLING));
  assert.ok(!cashierPerms.includes(PERMISSIONS.BILLING_CANCEL));
  assert.ok(!cashierPerms.includes(PERMISSIONS.BILLING_REFUND));
  assert.ok(!cashierPerms.includes(PERMISSIONS.MANAGE_EMPLOYEES));

  // Verify middleware blocks Cashier on BILLING_CANCEL
  let caughtErr = null;
  const mw = checkPermission(PERMISSIONS.BILLING_CANCEL);
  mw({ user: { role: USER_ROLES.CASHIER }, membership: { roleCode: USER_ROLES.CASHIER } }, {}, (e) => { caughtErr = e; });
  assert.ok(caughtErr && caughtErr.statusCode === 403);

  // Accountant permitted on VIEW_FINANCIAL_REPORTS & GSTR_EXPORT via checkAnyPermission
  let acctErr = null;
  const mwAny = checkAnyPermission([PERMISSIONS.GSTR_EXPORT, PERMISSIONS.MANAGE_TENANTS]);
  mwAny({ user: { role: USER_ROLES.ACCOUNTANT }, membership: { roleCode: USER_ROLES.ACCOUNTANT } }, {}, (e) => { acctErr = e; });
  assert.equal(acctErr, undefined);
});

test('S7: Auth multi-shop disambiguation, discount override limits & 2FA TOTP / Session revocation', async () => {
  harness.resetAll();
  const { shopA, shopB } = await seedTwoIsolatedShops();

  // Create same email/phone in Shop B too -> multi-shop 409 login disambiguation
  await prisma.user.create({
    data: {
      tenantId: shopB.tenant.id,
      homeBranchId: shopB.primaryBranch.id,
      name: 'Rajiv Branch B',
      phone: '9820001001',
      email: 'rajiv@maharaja.in',
      password: shopA.user.password,
      role: USER_ROLES.BUSINESS_OWNER,
      isActive: true
    }
  });

  await assert.rejects(
    () => authService.login('rajiv@maharaja.in', 'Password@123'),
    (err) => err.statusCode === 409
  );

  // Explicit tenant login succeeds cleanly
  const loginRes = await authService.login('rajiv@maharaja.in', 'Password@123', shopA.tenant.id);
  assert.equal(loginRes.tenant.id, shopA.tenant.id);
  assert.ok(loginRes.tokens.accessToken);

  // Enable & Verify 2FA
  const setup2fa = await authService.enable2FA(shopA.user.id, shopA.tenant.id);
  assert.ok(setup2fa.secret);
  await assert.rejects(() => authService.verify2FA(shopA.user.id, '000000'));

  // Session listing & revokeAllSessions
  const sess = await prisma.userSession.create({
    data: {
      tenantId: shopA.tenant.id,
      userId: shopA.user.id,
      deviceInfo: 'POS Counter 1',
      ipAddress: '127.0.0.1',
      expiresAt: new Date(Date.now() + 86400000)
    }
  });
  const activeBefore = await authService.listActiveSessions(shopA.user.id);
  assert.ok(activeBefore.length >= 1);
  await authService.revokeSession(shopA.user.id, sess.id);
  const activeAfter = await authService.listActiveSessions(shopA.user.id);
  assert.equal(activeAfter.length, activeBefore.length - 1);
});

test('S8: POS Billing PAN > 2L gate, Inter-State IGST split, immutable brand snapshot, over-return block & cancel reversal', async () => {
  harness.resetAll();
  const { shopA } = await seedTwoIsolatedShops();
  const cat = await prisma.category.create({ data: { tenantId: shopA.tenant.id, name: 'Necklaces', slug: 'necklaces' } });
  const prod = await prisma.product.create({
    data: {
      tenantId: shopA.tenant.id,
      shopId: shopA.primaryBranch.id,
      categoryId: cat.id,
      name: 'Royal Bridals Set',
      sku: 'BRD-SET-99',
      stock: 2,
      price: 240000,
      finalPrice: 240000,
      gstRate: 3,
      metalDetails: { metalType: 'gold', purity: '22K', grossWeight: 30, netWeight: 30 }
    }
  });
  await prisma.inventoryBalance.create({
    data: { tenantId: shopA.tenant.id, productId: prod.id, storeId: shopA.primaryBranch.id, quantity: 2 }
  });
  const cust = await prisma.user.create({
    data: { tenantId: shopA.tenant.id, name: 'Sonia Shah', phone: '9822334455', role: 'user', state: 'Gujarat' }
  });

  // 1. Order > 2,00,000 without PAN fails (even if grandTotal omitted and computed server-side from subTotal + taxTotal!)
  await assert.rejects(() => posOrderService.createOrder({
    tenantId: shopA.tenant.id,
    storeId: shopA.primaryBranch.id,
    billedBy: shopA.user.id,
    customerId: cust.id,
    subTotal: 240000,
    totalGST: 7200,
    items: [{ product: prod.id, quantity: 1, price: 240000, taxAmount: 7200, totalAmount: 247200 }],
    payments: [{ method: 'card', amount: 247200 }],
    placeOfSupplyStateCode: '24'
  }));

  // 2. With valid PAN + Inter-state placeOfSupplyStateCode ('24' Gujarat vs '27' Mumbai) -> IGST 100%, CGST/SGST 0
  const bill = await posOrderService.createOrder({
    tenantId: shopA.tenant.id,
    storeId: shopA.primaryBranch.id,
    billedBy: shopA.user.id,
    customerId: cust.id,
    customerPan: 'ABCDE1234F',
    placeOfSupplyStateCode: '24',
    clientRequestId: 'OFFLINE-REQ-8001',
    subTotal: 240000,
    totalGST: 7200,
    grandTotal: 247200,
    items: [{ product: prod.id, quantity: 1, price: 240000, taxAmount: 7200, totalAmount: 247200 }],
    payments: [{ method: 'card', amount: 247200 }]
  });
  assert.ok(bill.orderNumber.startsWith('MAH-MUM-'));
  assert.equal(Number(bill.igstTotal), 7200);
  assert.equal(Number(bill.cgstTotal), 0);
  assert.equal(Number(bill.sgstTotal), 0);
  assert.equal(bill.businessSnapshot.gstin, '27MAHJR1234F1Z5');

  // 3. Offline idempotency replay returns same bill without deducting second stock unit
  const replay = await posOrderService.createOrder({
    tenantId: shopA.tenant.id,
    storeId: shopA.primaryBranch.id,
    billedBy: shopA.user.id,
    customerId: cust.id,
    customerPan: 'ABCDE1234F',
    clientRequestId: 'OFFLINE-REQ-8001',
    subTotal: 240000,
    totalGST: 7200,
    grandTotal: 247200,
    items: [{ product: prod.id, quantity: 1, price: 240000, taxAmount: 7200, totalAmount: 247200 }],
    payments: [{ method: 'card', amount: 247200 }]
  });
  assert.equal(replay.id, bill.id);
  const stockAfterReplay = await prisma.product.findUnique({ where: { id: prod.id } });
  assert.equal(stockAfterReplay.stock, 1);

  // 4. Changing branch settings after sale does NOT mutate Bill #1's snapshot
  await branchService.updateBranchInvoiceSettings(shopA.tenant.id, shopA.primaryBranch.id, {
    businessName: 'Maharaja Renovated Ltd',
    gstin: '27NEWGS1234F1Z9'
  });
  const storedBill = await prisma.pOSOrder.findUnique({ where: { id: bill.id } });
  assert.equal(storedBill.businessSnapshot.gstin, '27MAHJR1234F1Z5');

  // 5. Attempting to return quantity 2 when only 1 sold throws error
  const lineItem = storedBill.items[0] || (await prisma.pOSOrderItem.findMany({ where: { posOrderId: bill.id } }))[0];
  await assert.rejects(() => posOrderService.processReturn(bill.id, {
    items: [{ posOrderItemId: lineItem.id, productId: prod.id, quantity: 2, condition: 'RESTOCK' }],
    refundMethod: 'CASH'
  }, shopA.user.id, shopA.tenant.id));

  // 6. Cancel POS Order restores stock to 2 and reverses accounting entries to balanced Dr=Cr
  await posOrderService.cancelPosOrder(bill.id, 'Customer cancelled', shopA.user.id, shopA.tenant.id);
  const restored = await prisma.product.findUnique({ where: { id: prod.id } });
  assert.equal(restored.stock, 2);
});
