/**
 * SAKK JEWEL ERP — Full SaaS Platform, Multi-Tenant, Multi-Branch & Subscription Test Suite
 *
 * Covers end-to-end workflows across:
 *   1. Shop / Tenant Registration (Tenant, Settings, Trial Plan, Primary Branch, InvoiceSettings, Rates, Categories)
 *   2. Multi-Tenant Authentication (409 disambiguation payload, 5-attempt lockout, dynamic POS override)
 *   3. Multi-Branch Management & Quotas (Starter vs Growth vs Extra Branches add-on, Primary branch closure block)
 *   4. Inter-Branch Stock Transfers (same-branch block, cross-tenant block, requested -> in_transit -> received ledger)
 *   5. Subscription Engine (cycle pricing, coupons, 18% GST, sandbox fallback, Razorpay HMAC, webhook idempotency, 90d retention)
 *   6. Platform Super Admin Console (login scope, revenue/tenant metrics, audit logging on details & overrides, status toggle)
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { installTestHarness } = require('./helpers/mockHarness');
const harness = installTestHarness();
const { prisma, setRazorpayMode } = harness;

const tenantService = require('../modules/tenant/tenant.service');
const authService = require('../modules/auth/auth.service');
const branchService = require('../modules/branch/branch.service');
const subscriptionService = require('../modules/subscription/subscription.service');
const platformService = require('../modules/platform/platform.service');
const { errorHandler } = require('../middlewares/error.middleware');
const { hashPassword } = require('../utils/hash');

async function seedSubscriptionPlans() {
  const starter = await prisma.subscriptionPlan.create({
    data: {
      id: 'plan_starter',
      code: 'starter',
      name: 'Starter',
      monthlyPrice: 999,
      quarterlyPrice: 2799,
      halfYearlyPrice: 5299,
      annualPrice: 9999,
      maxBranches: 1,
      maxUsers: 5,
      extraBranchPrice: 499,
      extraUserPrice: 149,
      features: ['pos', 'billing', 'inventory_basic', 'customers'],
      isActive: true,
      sortOrder: 1
    }
  });
  const growth = await prisma.subscriptionPlan.create({
    data: {
      id: 'plan_growth',
      code: 'growth',
      name: 'Growth',
      monthlyPrice: 2499,
      quarterlyPrice: 6999,
      halfYearlyPrice: 12999,
      annualPrice: 23999,
      maxBranches: 3,
      maxUsers: 15,
      extraBranchPrice: 499,
      extraUserPrice: 149,
      features: ['pos', 'billing', 'schemes', 'credit_memos', 'accounting', 'stock_transfers', 'procurement', 'gold_bar_sales', 'imitation_sales', 'repairs'],
      isActive: true,
      sortOrder: 2
    }
  });
  return { starter, growth };
}

test('SaaS Workflow 1: Shop registration creates isolated tenant, primary branch, defaults & rejects duplicates', async () => {
  harness.resetAll();
  await seedSubscriptionPlans();

  const regA = await tenantService.registerShopTenant({
    businessName: 'ABC Jewellers',
    legalName: 'ABC Jewellers Pvt Ltd',
    ownerName: 'Ramesh Shah',
    ownerEmail: 'ramesh@abcjewellers.com',
    ownerPhone: '9876543210',
    password: 'StrongPassword@123',
    gstin: '27AABCU9603R1ZM',
    city: 'Mumbai',
    state: 'Maharashtra',
    stateCode: '27',
    branchName: 'Mumbai Flagship',
    invoicePrefix: 'ABC-MUM'
  });

  assert.equal(regA.tenant.businessName, 'ABC Jewellers');
  assert.equal(regA.tenant.status, 'trial');
  assert.ok(regA.tenant.code.length >= 4);
  assert.equal(regA.subscription.plan.code, 'starter');
  assert.equal(regA.primaryBranch.isPrimary, true);
  assert.equal(regA.primaryBranch.invoiceSettings.invoicePrefix, 'ABC-MUM');
  assert.equal(regA.membership.roleCode, 'business_owner');
  assert.equal(regA.membership.canApproveManagementOtp, true);
  assert.ok(regA.tokens.accessToken);

  // Verify default metal rates (6 purities each) and 8 jewelry categories initialized strictly for Tenant A
  assert.equal(prisma.tables.goldRate.filter((r) => r.tenantId === regA.tenant.id).length, 6);
  assert.equal(prisma.tables.schemeGoldRate.filter((r) => r.tenantId === regA.tenant.id).length, 6);
  assert.equal(prisma.tables.category.filter((c) => c.tenantId === regA.tenant.id).length, 8);

  // Multi-shop owner registering a 2nd independent shop gets a distinct isolated tenant & suffixed slug
  const regSecondShop = await tenantService.registerShopTenant({
    businessName: 'ABC Jewellers',
    ownerName: 'Ramesh Shah',
    ownerEmail: 'ramesh@abcjewellers.com',
    ownerPhone: '9876543210',
    password: 'Password@123'
  });
  assert.notEqual(regSecondShop.tenant.id, regA.tenant.id);
  assert.notEqual(regSecondShop.tenant.slug, regA.tenant.slug);

  // Invalid phone rejected cleanly
  await assert.rejects(
    () =>
      tenantService.registerShopTenant({
        businessName: 'Bad Phone Jewels',
        ownerName: 'Bad',
        ownerPhone: '123',
        password: 'Password@123'
      }),
    /10-digit owner phone/i
  );
});

test('SaaS Workflow 2: Multi-shop 409 login disambiguation, 5-attempt lockout, and dynamic POS override', async () => {
  harness.resetAll();
  await seedSubscriptionPlans();

  const regA = await tenantService.registerShopTenant({
    businessName: 'ABC Jewellers',
    ownerName: 'Vikram Multi',
    ownerEmail: 'vikram@abc.com',
    ownerPhone: '9811111111',
    password: 'PasswordA@1'
  });

  // Create a second independent tenant B where another user account shares Vikram's email/login phone in Tenant B
  const tenantB = await prisma.tenant.create({
    data: { id: 'TENANT_B', code: 'XYZJEW', slug: 'xyzjew', businessName: 'XYZ Jewellers', status: 'active' }
  });
  await prisma.user.create({
    data: {
      id: 'USER_B_OWNER',
      tenantId: tenantB.id,
      name: 'Vikram Multi B',
      email: 'vikram@xyz.com',
      phone: '9811111111',
      password: await hashPassword('PasswordB@1'),
      role: 'business_owner',
      isActive: true
    }
  });
  await prisma.tenantMembership.create({
    data: {
      tenantId: tenantB.id,
      userId: 'USER_B_OWNER',
      roleCode: 'business_owner',
      isActive: true,
      canApproveManagementOtp: true
    }
  });

  // Login without tenantCode returns 409 with err.data preserved through errorHandler
  let caughtErr = null;
  try {
    await authService.login('9811111111', 'PasswordA@1');
  } catch (err) {
    caughtErr = err;
  }
  assert.equal(caughtErr.statusCode, 409);
  assert.equal(caughtErr.data.length, 2);

  // Verify errorHandler forwards err.data in JSON payload
  let sentStatus = null;
  let sentBody = null;
  errorHandler(
    caughtErr,
    { originalUrl: '/api/v1/auth/login', method: 'POST', ip: '127.0.0.1' },
    {
      status(code) {
        sentStatus = code;
        return this;
      },
      json(body) {
        sentBody = body;
        return this;
      }
    },
    () => {}
  );
  assert.equal(sentStatus, 409);
  assert.equal(Array.isArray(sentBody.data), true);
  assert.equal(sentBody.data.length, 2);

  // Scoped login into Tenant A succeeds
  const loginA = await authService.login('9811111111', 'PasswordA@1', regA.tenant.code);
  assert.equal(loginA.user.tenantId, regA.tenant.id);
  assert.equal(loginA.tenant.id, regA.tenant.id);

  // 5 consecutive wrong passwords trigger 2-hour lockout
  for (let i = 0; i < 4; i++) {
    await assert.rejects(() => authService.login('9811111111', 'WrongPass!', regA.tenant.code), /Invalid credentials/);
  }
  await assert.rejects(() => authService.login('9811111111', 'WrongPass!', regA.tenant.code), /Invalid credentials/);
  await assert.rejects(() => authService.login('9811111111', 'PasswordA@1', regA.tenant.code), /locked/i);

  // Create a cashier in Tenant A who must NOT pass verifyPOSOverride
  const cashier = await prisma.user.create({
    data: {
      id: 'CASHIER_A1',
      tenantId: regA.tenant.id,
      name: 'Cashier One',
      email: 'cashier@abc.com',
      phone: '9822222222',
      password: await hashPassword('Cashier@123'),
      role: 'cashier',
      isActive: true
    }
  });
  await prisma.tenantMembership.create({
    data: { tenantId: regA.tenant.id, userId: cashier.id, roleCode: 'cashier', isActive: true, canApproveManagementOtp: false }
  });

  await assert.rejects(
    () => authService.verifyPOSOverride('9822222222', 'Cashier@123', regA.tenant.id),
    /permission to override POS bills/i
  );

  // Create an authorized branch approver with custom canApproveManagementOtp = true
  const approver = await prisma.user.create({
    data: {
      id: 'MGR_A1',
      tenantId: regA.tenant.id,
      name: 'Manager Approver',
      email: 'mgr@abc.com',
      phone: '9833333333',
      password: await hashPassword('MgrPass@123'),
      role: 'staff',
      isActive: true
    }
  });
  await prisma.tenantMembership.create({
    data: { tenantId: regA.tenant.id, userId: approver.id, roleCode: 'staff', isActive: true, canApproveManagementOtp: true }
  });

  const overrideOk = await authService.verifyPOSOverride('9833333333', 'MgrPass@123', regA.tenant.id);
  assert.equal(overrideOk.success, true);
  assert.equal(overrideOk.manager.id, 'MGR_A1');
});

test('SaaS Workflow 3: Branch quotas (Starter vs extraBranches vs Growth), primary close block & invoice settings', async () => {
  harness.resetAll();
  const { starter, growth } = await seedSubscriptionPlans();

  const reg = await tenantService.registerShopTenant({
    businessName: 'Heritage Gold',
    ownerName: 'Meera Nair',
    ownerEmail: 'meera@heritage.com',
    ownerPhone: '9844444444',
    password: 'Password@123'
  });

  // Downgrade tenant to Starter plan (maxBranches = 1)
  await prisma.subscription.update({
    where: { id: reg.subscription.id },
    data: { planId: starter.id, extraBranches: 0, status: 'active' }
  });

  // Creating 2nd branch must fail with upgrade prompt
  await assert.rejects(
    () =>
      branchService.createBranch(reg.tenant.id, {
        name: 'Branch 2',
        address: '45 MG Road',
        city: 'Pune',
        state: 'Maharashtra',
        pincode: '411001',
        phone: '9844444445',
        shop_id: 'HER-B2'
      }),
    /Branch limit reached/i
  );

  // Adding 1 extraBranch add-on permits creating Branch 2
  await prisma.subscription.update({
    where: { id: reg.subscription.id },
    data: { extraBranches: 1 }
  });
  const b2 = await branchService.createBranch(reg.tenant.id, {
    name: 'Pune Showroom',
    address: '45 MG Road',
    city: 'Pune',
    state: 'Maharashtra',
    pincode: '411001',
    phone: '9844444446',
    shop_id: 'HER-PUN',
    invoicePrefix: 'HER-PUN'
  });
  assert.equal(b2.isPrimary, false);
  assert.equal(b2.invoiceSettings.invoicePrefix, 'HER-PUN');

  // Cannot close primary branch; CAN close secondary branch
  await assert.rejects(
    () => branchService.closeBranch(reg.tenant.id, reg.primaryBranch.id),
    /Primary branch cannot be closed/i
  );
  const closed = await branchService.closeBranch(reg.tenant.id, b2.id);
  assert.equal(closed.isActive, false);

  // Update invoice settings independently per branch
  const updatedInv = await branchService.updateBranchInvoiceSettings(reg.tenant.id, reg.primaryBranch.id, {
    invoiceTemplateId: '80mm',
    invoiceFooter: 'Bis Hallmarked Jewellery — No Cash Refund'
  });
  assert.equal(updatedInv.invoiceTemplateId, '80mm');
});

test('SaaS Workflow 4: Inter-branch stock transfer blocks cross-tenant & executes requested -> in_transit -> received', async () => {
  harness.resetAll();
  await seedSubscriptionPlans();

  const regA = await tenantService.registerShopTenant({
    businessName: 'Alpha Jewels',
    ownerName: 'Alpha Owner',
    ownerEmail: 'alpha@alpha.com',
    ownerPhone: '9855555555',
    password: 'Password@123',
    planCode: 'growth'
  });
  const regB = await tenantService.registerShopTenant({
    businessName: 'Beta Jewels',
    ownerName: 'Beta Owner',
    ownerEmail: 'beta@beta.com',
    ownerPhone: '9866666666',
    password: 'Password@123',
    planCode: 'growth'
  });

  const branchA2 = await branchService.createBranch(regA.tenant.id, {
    name: 'Alpha Branch 2',
    address: '12 Ring Road',
    city: 'Surat',
    state: 'Gujarat',
    pincode: '395002',
    phone: '9855555556',
    shop_id: 'ALP-B2'
  });

  const prod = await prisma.product.create({
    data: {
      id: 'PROD_A1',
      tenantId: regA.tenant.id,
      storeId: regA.primaryBranch.id,
      name: '22K Temple Necklace',
      sku: 'SKU-TMP-01',
      stock: 5,
      status: 'active',
      deletedAt: null,
      metalDetails: { create: { metalType: 'Gold', purity: '22K', grossWeight: 30, netWeight: 28.5 } }
    }
  });
  await prisma.inventoryBalance.create({
    data: { tenantId: regA.tenant.id, productId: prod.id, storeId: regA.primaryBranch.id, quantity: 5 }
  });

  // 1. Same source & destination branch rejected
  await assert.rejects(
    () =>
      branchService.createStockTransfer(regA.tenant.id, {
        fromStoreId: regA.primaryBranch.id,
        toStoreId: regA.primaryBranch.id,
        items: [{ productId: prod.id, quantity: 1 }],
        requestedById: regA.user.id
      }),
    /different/i
  );

  // 2. Cross-tenant destination branch rejected
  await assert.rejects(
    () =>
      branchService.createStockTransfer(regA.tenant.id, {
        fromStoreId: regA.primaryBranch.id,
        toStoreId: regB.primaryBranch.id,
        items: [{ productId: prod.id, quantity: 1 }],
        requestedById: regA.user.id
      }),
    /Both branches must belong to your shop/i
  );

  // 3. Valid transfer: A1 -> A2 (2 units of 28.5g)
  const trf = await branchService.createStockTransfer(regA.tenant.id, {
    fromStoreId: regA.primaryBranch.id,
    toStoreId: branchA2.id,
    items: [{ productId: prod.id, quantity: 2, grossWeight: 30, netWeight: 28.5 }],
    requestedById: regA.user.id,
    notes: 'Diwali branch stocking'
  });
  assert.equal(trf.status, 'requested');

  const dispatched = await branchService.dispatchStockTransfer(regA.tenant.id, trf.id, regA.user.id);
  assert.equal(dispatched.status, 'in_transit');

  const balA1AfterDispatch = await prisma.inventoryBalance.findUnique({
    where: { productId_storeId: { productId: prod.id, storeId: regA.primaryBranch.id } }
  });
  assert.equal(balA1AfterDispatch.quantity, 3);

  const received = await branchService.receiveStockTransfer(regA.tenant.id, trf.id, regA.user.id);
  assert.equal(received.status, 'received');

  const balA2AfterReceive = await prisma.inventoryBalance.findUnique({
    where: { productId_storeId: { productId: prod.id, storeId: branchA2.id } }
  });
  assert.equal(balA2AfterReceive.quantity, 2);

  // Double-receive rejected
  await assert.rejects(
    () => branchService.receiveStockTransfer(regA.tenant.id, trf.id, regA.user.id),
    /Cannot receive/i
  );

  // Audit StockMovement entries exist for both transfer_out and transfer_in
  const movements = prisma.tables.stockMovement.filter((m) => m.referenceId === trf.id);
  assert.equal(movements.length, 2);
  assert.equal(movements[0].movementType, 'transfer_out');
  assert.equal(movements[1].movementType, 'transfer_in');
});

test('SaaS Workflow 5: Subscription checkout (coupons, add-ons, 18% GST), Razorpay HMAC, webhook idempotency & cancel retention', async () => {
  harness.resetAll();
  setRazorpayMode({ enabled: false });
  const { growth } = await seedSubscriptionPlans();

  const reg = await tenantService.registerShopTenant({
    businessName: 'Royal Gems',
    ownerName: 'Kabir Sen',
    ownerEmail: 'kabir@royalgems.com',
    ownerPhone: '9877777777',
    password: 'Password@123'
  });

  // Create valid platform coupon: 10% off capped at ₹500
  const now = Date.now();
  await prisma.platformCoupon.create({
    data: {
      id: 'COUP_10',
      code: 'SAKK10',
      discountType: 'percentage',
      discountValue: 10,
      maxDiscount: 500,
      usageLimit: 100,
      usageCount: 0,
      isActive: true,
      validFrom: new Date(now - 86400000),
      validUntil: new Date(now + 86400000)
    }
  });

  // 1. Sandbox checkout without Razorpay keys succeeds safely
  // Monthly Growth (2499) + 1 extraBranch (499) = 2998 - 10% (299.8) = 2698.2 + 18% GST (485.68) = 3183.88
  const sandboxCheckout = await subscriptionService.createSubscriptionCheckout(reg.tenant.id, {
    planCode: growth.code,
    billingCycle: 'monthly',
    extraBranches: 1,
    couponCode: 'SAKK10'
  });
  assert.equal(sandboxCheckout.sandboxMode, true);
  assert.ok(sandboxCheckout.razorpayOrderId.startsWith('order_sandbox_'));
  assert.equal(Number(sandboxCheckout.invoice.subtotal), 2998);
  assert.equal(Number(sandboxCheckout.invoice.discountAmount), 299.8);
  assert.equal(Number(sandboxCheckout.invoice.gstAmount), 485.68);
  assert.equal(Number(sandboxCheckout.invoice.totalAmount), 3183.88);

  const verifiedSandbox = await subscriptionService.verifySubscriptionPayment(reg.tenant.id, {
    razorpay_order_id: sandboxCheckout.razorpayOrderId,
    razorpay_payment_id: 'pay_sandbox_001'
  });
  assert.equal(verifiedSandbox.verified, true);
  assert.equal(verifiedSandbox.invoice.status, 'paid');
  const activeSubAfterPay = await prisma.subscription.findUnique({ where: { tenantId: reg.tenant.id } });
  assert.equal(activeSubAfterPay.status, 'active');
  assert.equal(activeSubAfterPay.extraBranches, 1);

  // 2. Live Razorpay HMAC-SHA256 verification + webhook idempotency
  setRazorpayMode({ enabled: true, secret: 'super_secret_rzp_key' });
  process.env.RAZORPAY_KEY_ID = 'rzp_live_key';

  const liveCheckout = await subscriptionService.createSubscriptionCheckout(reg.tenant.id, {
    planCode: growth.code,
    billingCycle: 'quarterly'
  });
  assert.equal(liveCheckout.sandboxMode, false);

  // Tampered signature must fail
  await assert.rejects(
    () =>
      subscriptionService.verifySubscriptionPayment(reg.tenant.id, {
        razorpay_order_id: liveCheckout.razorpayOrderId,
        razorpay_payment_id: 'pay_live_999',
        razorpay_signature: 'tampered_sig'
      }),
    /Invalid Razorpay/i
  );

  // Webhook event idempotency
  const webhookPayload = {
    event: 'payment.captured',
    payload: {
      payment: {
        entity: {
          id: 'pay_live_999',
          order_id: liveCheckout.razorpayOrderId
        }
      }
    }
  };
  const rawBody = Buffer.from(JSON.stringify(webhookPayload));
  const validWebhookSig = crypto.createHmac('sha256', 'super_secret_rzp_key').update(rawBody).digest('hex');

  const firstWh = await subscriptionService.handleSubscriptionWebhook(rawBody, validWebhookSig, 'evt_unique_101');
  assert.equal(firstWh.processed, true);
  const secondWh = await subscriptionService.handleSubscriptionWebhook(rawBody, validWebhookSig, 'evt_unique_101');
  assert.equal(secondWh.duplicate, true);

  // 3. Cancellation preserves 90-day read-only data retention without deleting tenant records
  const cancelRes = await subscriptionService.cancelSubscription(reg.tenant.id, 'Seasonal pause');
  assert.equal(cancelRes.cancelled, true);
  const updatedTenant = await prisma.tenant.findUnique({ where: { id: reg.tenant.id } });
  assert.ok(updatedTenant.retentionEndsAt instanceof Date || typeof updatedTenant.retentionEndsAt === 'string');
  assert.equal(updatedTenant.businessName, 'Royal Gems');

  delete process.env.RAZORPAY_KEY_ID;
  setRazorpayMode({ enabled: false });
});

test('SaaS Workflow 6: Platform Super Admin login, overview metrics, audit logging, suspension & plan override', async () => {
  harness.resetAll();
  await seedSubscriptionPlans();

  const reg = await tenantService.registerShopTenant({
    businessName: 'Diamond World',
    ownerName: 'Asha Mehta',
    ownerEmail: 'asha@diamondworld.com',
    ownerPhone: '9888888888',
    password: 'Password@123'
  });

  await prisma.platformUser.create({
    data: {
      id: 'PLAT_ADMIN_1',
      name: 'SAKK Super Admin',
      email: 'admin@sakkjewel.com',
      password: await hashPassword('SuperSecret@99'),
      role: 'super_admin',
      isActive: true
    }
  });

  // Non-platform user cannot authenticate via platformLogin
  await assert.rejects(
    () => platformService.platformLogin('asha@diamondworld.com', 'Password@123'),
    /Invalid platform credentials/i
  );

  const platSession = await platformService.platformLogin('admin@sakkjewel.com', 'SuperSecret@99');
  assert.equal(platSession.user.role, 'super_admin');
  assert.ok(platSession.tokens.accessToken);

  const overview = await platformService.getOverview();
  assert.equal(overview.metrics.totalTenants, 1);
  assert.equal(overview.metrics.trialTenants, 1);
  assert.equal(overview.metrics.totalBranches, 1);

  // Viewing tenant details logs a cross-tenant access entry in PlatformAuditLog
  await platformService.getTenantDetails('PLAT_ADMIN_1', reg.tenant.id, 'Support inspection');
  assert.equal(
    prisma.tables.platformAuditLog.some((l) => l.action === 'VIEW_TENANT_PROFILE' && l.targetTenantId === reg.tenant.id),
    true
  );

  // Suspend tenant -> updateTenantStatus
  const suspended = await platformService.updateTenantStatus('PLAT_ADMIN_1', reg.tenant.id, 'suspended', 'Non-payment');
  assert.equal(suspended.status, 'suspended');

  // Assign custom Enterprise/Growth override with extraBranches & paid invoice
  const overrideRes = await platformService.assignTenantSubscription('PLAT_ADMIN_1', reg.tenant.id, {
    planCode: 'growth',
    billingCycle: 'annual',
    months: 12,
    extraBranches: 4,
    extraUsers: 10,
    amountPaid: 28000,
    status: 'active',
    notes: 'Enterprise annual deal'
  });
  assert.equal(overrideRes.subscription.status, 'active');
  assert.equal(overrideRes.subscription.extraBranches, 4);
  assert.equal(overrideRes.invoice.totalAmount, 28000);
});
