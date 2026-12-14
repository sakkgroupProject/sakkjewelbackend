const test = require('node:test');
const assert = require('node:assert/strict');
const { installTestHarness } = require('./helpers/mockHarness');
const harness = installTestHarness();
const { prisma } = harness;

const validate = require('../middlewares/validate.middleware');
const erpVal = require('../validations/erp.validation');
const tenantService = require('../modules/tenant/tenant.service');
const posService = require('../modules/pos-order/pos-order.service');

test('AUD-02: Joi validation middleware rejects invalid POS, Accounting, Procurement & Manufacturing payloads', async () => {
  const runValidation = (schema, body, params = {}) =>
    new Promise((resolve) => {
      const req = { body, params, query: {} };
      validate(schema)(req, {}, (err) => resolve(err || null));
    });

  const errPos = await runValidation(erpVal.createPosOrder, { items: [] });
  assert.ok(errPos && errPos.statusCode === 400, 'Expected 400 on empty POS items');

  const errExp = await runValidation(erpVal.createExpense, { amount: -100, category: 'Tea' });
  assert.ok(errExp && errExp.statusCode === 400, 'Expected 400 on negative expense');

  const errJv = await runValidation(erpVal.createJournalVoucher, { lines: [{ accountCode: '1001_CASH', debit: 100 }] });
  assert.ok(errJv && errJv.statusCode === 400, 'Expected 400 on single-line journal voucher');

  const okPos = await runValidation(erpVal.createPosOrder, {
    items: [{ productId: 'prod-1', quantity: 1 }],
    payments: [{ method: 'cash', amount: 5000 }],
    notes: 'Walk-in'
  });
  assert.equal(okPos, null);
});

test('AUD-03: POS updateOrder reverses prior GL entries and reposts balanced AccountingEntry rows', async () => {
  await prisma.subscriptionPlan.create({
    data: {
      id: 'plan_aud_03',
      code: 'starter',
      name: 'Starter',
      monthlyPrice: 2499,
      quarterlyPrice: 6999,
      halfYearlyPrice: 12999,
      annualPrice: 23999,
      maxBranches: 5,
      maxUsers: 20,
      extraBranchPrice: 499,
      extraUserPrice: 149,
      features: ['pos', 'billing', 'accounting'],
      isActive: true
    }
  });
  const reg = await tenantService.registerShopTenant({
    businessName: 'Audit Fix Jewels',
    legalName: 'Audit Fix Jewels Pvt Ltd',
    ownerName: 'Audit Owner',
    ownerEmail: 'auditfix@sakk.test',
    ownerPhone: '9911002233',
    password: 'Password@123'
  });
  const tenantId = reg.tenant.id;
  const storeId = reg.primaryBranch.id;
  const userId = reg.user.id;

  const prod = await prisma.product.create({
    data: {
      id: 'AUD03_PROD_1',
      tenantId,
      storeId,
      name: '22K Gold Ring',
      sku: 'RING-AUD-03',
      stock: 5,
      price: 10000,
      purchasePrice: 7000,
      finalPrice: 10300,
      status: 'active',
      metalDetails: { create: { metalType: 'Gold', purity: '22K', grossWeight: 2, netWeight: 2 } }
    }
  });
  await prisma.inventoryBalance.create({
    data: { tenantId, productId: prod.id, storeId, quantity: 5 }
  });

  const created = await posService.createOrder({
    tenantId,
    storeId,
    billedBy: userId,
    items: [{ product: prod.id, quantity: 1, price: 10000, taxAmount: 300, totalAmount: 10300 }],
    payments: [{ method: 'cash', amount: 10300 }],
    subTotal: 10000,
    totalGST: 300,
    grandTotal: 10300
  });

  await posService.updateOrder(created.id, {
    tenantId,
    billedBy: userId,
    items: [{ product: prod.id, quantity: 1, price: 12000, taxAmount: 360, totalAmount: 12360 }],
    payments: [{ method: 'cash', amount: 12360 }],
    subTotal: 12000,
    totalGST: 360,
    grandTotal: 12360
  });

  const entries = await prisma.accountingEntry.findMany({
    where: { tenantId, referenceId: created.id }
  });
  const totalDebit = entries.reduce((s, e) => s + Number(e.debit || 0), 0);
  const totalCredit = entries.reduce((s, e) => s + Number(e.credit || 0), 0);
  assert.ok(Math.abs(totalDebit - totalCredit) < 0.01, `GL unbalanced: D=${totalDebit} C=${totalCredit}`);

  const netCashDebit = entries
    .filter((e) => e.accountCode === '1001_CASH')
    .reduce((s, e) => s + Number(e.debit || 0) - Number(e.credit || 0), 0);
  assert.equal(Number(netCashDebit.toFixed(2)), 12360);
});

test('SAKK Platform Team CRUD: create, list, role update & self-disable guard', async () => {
  const platformService = require('../modules/platform/platform.service');
  const superAdmin = await prisma.platformUser.create({
    data: {
      id: 'plat-sa-1',
      email: 'sa@sakkgroup.test',
      name: 'SAKK Super Admin',
      password: 'hashed_pw',
      role: 'platform_super_admin',
      isActive: true
    }
  });

  const support = await platformService.createPlatformUser(superAdmin.id, {
    name: 'Support Agent',
    email: 'support@sakkgroup.test',
    password: 'Password@123',
    role: 'platform_support'
  });
  assert.equal(support.role, 'platform_support');

  const updated = await platformService.updatePlatformUser(superAdmin.id, support.id, {
    role: 'subscription_manager',
    isActive: false
  });
  assert.equal(updated.role, 'subscription_manager');
  assert.equal(updated.isActive, false);

  await assert.rejects(
    () => platformService.updatePlatformUser(superAdmin.id, superAdmin.id, { isActive: false }),
    /Cannot deactivate your own Super Admin account/i
  );

  const staff = await platformService.listPlatformUsers();
  assert.ok(staff.some((u) => u.email === 'support@sakkgroup.test'));
});
