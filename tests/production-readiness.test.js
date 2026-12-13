const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { installTestHarness } = require('./helpers/mockHarness');

const harness = installTestHarness();
const { prisma, setRazorpayMode } = harness;

const tenantService = require('../modules/tenant/tenant.service');
const hrPayrollService = require('../modules/tenant/hr-payroll.service');
const taxComplianceService = require('../modules/accounting/tax-compliance.service');
const cashbookService = require('../modules/accounting/cashbook.service');
const accountingService = require('../modules/accounting/accounting.service');
const subscriptionService = require('../modules/subscription/subscription.service');
const goldBarController = require('../modules/gold-bar-sale/gold-bar-sale.controller');
const imitationController = require('../modules/imitation-sale/imitation-sale.controller');
const paymentController = require('../modules/payment/payment.controller');
const orderService = require('../modules/order/order.service');
const crmService = require('../modules/user/crm.service');
const platformService = require('../modules/platform/platform.service');
const reportsService = require('../modules/reports/reports.service');
const expenseService = require('../modules/accounting/expense.service');
const manufacturingService = require('../modules/manufacturing/manufacturing.service');
const stockAuditService = require('../modules/audit/stock-audit.service');
const hallmarkingService = require('../modules/audit/hallmarking.service');
const counterMetalService = require('../modules/branch/counter-metal.service');
const procurementExtrasService = require('../modules/vendor-purchase/procurement-extras.service');
const inventoryService = require('../modules/product/inventory.service');
const posOrderService = require('../modules/pos-order/pos-order.service');
const showroomFlowsService = require('../modules/pos-order/showroom-flows.service');
const wholesaleContractsService = require('../modules/vendor-purchase/wholesale-contracts.service');
const schemeService = require('../modules/scheme/scheme.service');
const repairController = require('../modules/repair/repair.controller');
const subscriptionController = require('../modules/subscription/subscription.controller');
const razorpayWebhook = require('../modules/payment/razorpay.webhook');
const creditMemoController = require('../modules/credit-memo/creditMemo.controller');
const accountingController = require('../modules/accounting/accounting.controller');
const authService = require('../modules/auth/auth.service');
const otpService = require('../utils/otpService');
const { cacheHelper } = require('../config');
const { authenticate } = require('../middlewares/auth.middleware');
const crypto = require('crypto');
const crmService2 = crmService;
const { resolveBranchIdForTenant, nextBranchDocumentNumber } = require('../utils/businessSnapshot');

const createMockRes = () => {
  const out = { statusCode: 200, body: null, headers: {} };
  return {
    setHeader(k, v) { out.headers[String(k).toLowerCase()] = v; return this; },
    status(code) { out.statusCode = code; return this; },
    json(payload) { out.body = payload; return out; },
    send(payload) { out.body = payload; return out; },
    getOut: () => out
  };
};

test('PR1: closeFiscalYear queries and writes FiscalPeriod.name (matching schema) & preserves closedAt', async () => {
  harness.resetAll();
  const plan = await prisma.subscriptionPlan.create({
    data: { code: 'growth', name: 'Growth', monthlyPrice: 2499, maxBranches: 3, maxUsers: 25, isActive: true, features: ['pos', 'accounting'] }
  });
  const reg = await tenantService.registerShopTenant({
    businessName: 'Pristine Jewels',
    ownerName: 'Asha',
    ownerEmail: 'asha@pristine.com',
    ownerPhone: '9800001111',
    password: 'Password@123',
    planCode: plan.code
  });

  const startDate = new Date('2025-04-01T00:00:00Z');
  const endDate = new Date('2026-03-31T23:59:59Z');
  const res = await accountingService.closeFiscalYear(
    reg.tenant.id,
    { code: 'FY2025-26', startDate, endDate },
    reg.user.id
  );

  assert.equal(res.period.name, 'FY2025-26');
  assert.equal(res.period.isLocked, true);
  assert.ok(res.period.closedAt);

  // Calling closeFiscalYear a second time on same FY finds existing row by `name` (idempotent update)
  const res2 = await accountingService.closeFiscalYear(
    reg.tenant.id,
    { name: 'FY2025-26', startDate, endDate },
    reg.user.id
  );
  assert.equal(res2.period.id, res.period.id);
});

test('PR2: Concurrent subscription checkouts produce unique SJ-SUB invoice numbers without collision', async () => {
  harness.resetAll();
  setRazorpayMode({ enabled: false });
  const plan = await prisma.subscriptionPlan.create({
    data: { code: 'starter', name: 'Starter', monthlyPrice: 999, maxBranches: 1, maxUsers: 5, isActive: true, features: ['pos'] }
  });
  const reg1 = await tenantService.registerShopTenant({
    businessName: 'Shop One',
    ownerName: 'U1',
    ownerEmail: 'u1@shop.com',
    ownerPhone: '9800002221',
    password: 'Password@123',
    planId: plan.id
  });
  const reg2 = await tenantService.registerShopTenant({
    businessName: 'Shop Two',
    ownerName: 'U2',
    ownerEmail: 'u2@shop.com',
    ownerPhone: '9800002222',
    password: 'Password@123',
    planId: plan.id
  });

  const [c1, c2] = await Promise.all([
    subscriptionService.createSubscriptionCheckout(reg1.tenant.id, { planCode: 'starter', billingCycle: 'monthly' }),
    subscriptionService.createSubscriptionCheckout(reg2.tenant.id, { planCode: 'starter', billingCycle: 'monthly' })
  ]);

  assert.notEqual(c1.invoice.invoiceNumber, c2.invoice.invoiceNumber);
  assert.ok(c1.invoice.invoiceNumber.startsWith('SJ-SUB-'));
  assert.ok(c2.invoice.invoiceNumber.startsWith('SJ-SUB-'));
});

test('PR3: GoldBarSale and ImitationSale post Cashbook + balanced AccountingEntry and reverse on delete', async () => {
  harness.resetAll();
  const plan = await prisma.subscriptionPlan.create({
    data: { code: 'enterprise', name: 'Enterprise', monthlyPrice: 4999, maxBranches: 10, maxUsers: 50, isActive: true, features: ['pos', 'gold_bar_sales', 'imitation_sales', 'accounting'] }
  });
  const reg = await tenantService.registerShopTenant({
    businessName: 'Bullion Craft',
    ownerName: 'Dev',
    ownerEmail: 'dev@bullion.com',
    ownerPhone: '9800003333',
    password: 'Password@123',
    planCode: plan.code
  });

  const gbReq = {
    body: { purity: '24K', quantity: 1, netWeight: 10, grossWeight: 10, metalRate: 7500, gstAmount: 2250, grandTotal: 77250, paymentMode: 'cash' },
    user: reg.user,
    tenantId: reg.tenant.id,
    branchId: reg.primaryBranch.id,
    shopCode: reg.primaryBranch.shop_id
  };
  const gbRes = createMockRes();
  await goldBarController.creategoldBarSale(gbReq, gbRes);
  assert.equal(gbRes.getOut().statusCode, 201);
  const createdGb = gbRes.getOut().body.data;

  const imReq = {
    body: { productName: 'Bridal Kundan Choker', unitPrice: 10000, discount: 0, gstAmount: 300, grandTotal: 10300, paymentMode: 'upi' },
    user: reg.user,
    tenantId: reg.tenant.id,
    branchId: reg.primaryBranch.id,
    shopCode: reg.primaryBranch.shop_id
  };
  const imRes = createMockRes();
  await imitationController.createImitationSale(imReq, imRes);
  assert.equal(imRes.getOut().statusCode, 201);
  const createdIm = imRes.getOut().body.data;

  const entries = await prisma.accountingEntry.findMany({ where: { tenantId: reg.tenant.id } });
  const totalDebit = entries.reduce((s, e) => s + Number(e.debit || 0), 0);
  const totalCredit = entries.reduce((s, e) => s + Number(e.credit || 0), 0);
  assert.equal(Number(totalDebit.toFixed(2)), Number((77250 + 10300).toFixed(2)));
  assert.equal(Number(totalDebit.toFixed(2)), Number(totalCredit.toFixed(2)));

  // Cashbook should have cash_in for Cash GoldBarSale
  const cashEntries = await prisma.cashbook.findMany({ where: { tenantId: reg.tenant.id } });
  assert.equal(cashEntries.length, 1);
  assert.equal(cashEntries[0].type, 'cash_in');
  assert.equal(Number(cashEntries[0].amount), 77250);

  // Delete reverses balanced journal & writes cash_out
  const delRes = createMockRes();
  await goldBarController.deletegoldBarSale({ params: { id: createdGb.id }, user: reg.user, tenantId: reg.tenant.id }, delRes);
  assert.equal(delRes.getOut().statusCode, 200);

  const afterDelEntries = await prisma.accountingEntry.findMany({ where: { tenantId: reg.tenant.id } });
  const netDebits = afterDelEntries.reduce((s, e) => s + Number(e.debit || 0), 0);
  const netCredits = afterDelEntries.reduce((s, e) => s + Number(e.credit || 0), 0);
  assert.equal(Number(netDebits.toFixed(2)), Number(netCredits.toFixed(2)));
  assert.ok(createdIm.orderNumber.includes('-IMU-'));
});

test('PR4: No hardcoded live Razorpay secrets remain in client UI or mobile constants', () => {
  const root = path.resolve(__dirname, '..', '..');
  const filesToCheck = [
    'mobile/lib/app/config/constants.dart',
    'mobile/lib/modules/profile/screens/scheme_enrollment_screen.dart',
    'mobile/lib/modules/profile/screens/scheme_statements_screen.dart',
    'website/src/Component/SaaS/AdminSubscription.jsx',
    'website/src/Component/Admin/AdminPaymentsPage.jsx'
  ];

  for (const rel of filesToCheck) {
    const content = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.ok(!content.includes('rzp_live_TSLCTYyzFj752J'), `Hardcoded live Razorpay key leaked in ${rel}`);
    assert.ok(!content.includes('HYwjjvEv6NpWzhSLPUjslqaG'), `Hardcoded Razorpay secret leaked in ${rel}`);
  }
});

test('PR5: Payment CSV export escapes formulas, PDF receipt starts with %PDF-1.4, and bulk ZIP starts with PK', async () => {
  harness.resetAll();
  const plan = await prisma.subscriptionPlan.create({
    data: { code: 'growth', name: 'Growth', monthlyPrice: 2499, maxBranches: 3, maxUsers: 25, isActive: true, features: ['pos'] }
  });
  const regA = await tenantService.registerShopTenant({
    businessName: 'Export Jewels A',
    ownerName: '=SUM(A1)',
    ownerEmail: 'expa@jewel.com',
    ownerPhone: '9811110001',
    password: 'Password@123',
    planCode: plan.code
  });
  const regB = await tenantService.registerShopTenant({
    businessName: 'Export Jewels B',
    ownerName: 'Bob',
    ownerEmail: 'expb@jewel.com',
    ownerPhone: '9811110002',
    password: 'Password@123',
    planCode: plan.code
  });

  const ordA = await prisma.order.create({
    data: {
      tenantId: regA.tenant.id,
      storeId: regA.primaryBranch.id,
      userId: regA.user.id,
      orderNumber: 'ORD-A-001',
      subTotal: 10000,
      taxTotal: 300,
      discountTotal: 0,
      grandTotal: 10300,
      paymentStatus: 'completed',
      paymentMethod: 'upi',
      orderStatus: 'processing',
      businessSnapshot: { displayName: 'Export Jewels A', gstin: '27AAA0001A1Z5' }
    }
  });
  const ordB = await prisma.order.create({
    data: {
      tenantId: regB.tenant.id,
      storeId: regB.primaryBranch.id,
      userId: regB.user.id,
      orderNumber: 'ORD-B-999',
      subTotal: 5000,
      taxTotal: 150,
      discountTotal: 0,
      grandTotal: 5150,
      paymentStatus: 'completed',
      paymentMethod: 'card',
      orderStatus: 'processing'
    }
  });

  const expRes = createMockRes();
  await paymentController.exportPayments(
    { query: {}, tenantId: regA.tenant.id, branchId: regA.primaryBranch.id, user: regA.user },
    expRes
  );
  assert.equal(expRes.getOut().statusCode, 200);
  const csv = String(expRes.getOut().body);
  assert.ok(csv.includes('ORD-A-001'));
  assert.ok(!csv.includes('ORD-B-999'), 'Cross-tenant order leaked into CSV export');
  assert.ok(csv.includes("'=SUM(A1)"), 'CSV formula injection must be escaped');

  const pdfRes = createMockRes();
  await paymentController.downloadPaymentReceipt(
    { params: { orderId: ordA.id }, tenantId: regA.tenant.id, user: regA.user },
    pdfRes
  );
  assert.equal(pdfRes.getOut().statusCode, 200);
  assert.ok(Buffer.isBuffer(pdfRes.getOut().body));
  assert.ok(pdfRes.getOut().body.toString('ascii', 0, 8).startsWith('%PDF-1.4'));

  const zipBuf = await orderService.generateBulkInvoicesZip([ordA.id, ordB.id], regA.user.id, true, regA.tenant.id);
  assert.ok(Buffer.isBuffer(zipBuf));
  assert.equal(zipBuf.readUInt32LE(0), 0x04034b50, 'Valid PKZIP local header required');
  assert.ok(!zipBuf.toString('utf8').includes('ORD-B-999'), 'Cross-tenant invoice included in bulk ZIP');
});

test('PR6: CRM complaints support creation, tenant-scoped listing, and resolution workflow', async () => {
  harness.resetAll();
  const plan = await prisma.subscriptionPlan.create({
    data: { code: 'growth', name: 'Growth', monthlyPrice: 2499, maxBranches: 3, maxUsers: 25, isActive: true, features: ['crm'] }
  });
  const shop = await tenantService.registerShopTenant({
    businessName: 'CRM Gold',
    ownerName: 'Riya',
    ownerEmail: 'riya@crm.com',
    ownerPhone: '9822220001',
    password: 'Password@123',
    planCode: plan.code
  });
  const cmp = await crmService.createComplaint(shop.tenant.id, {
    customerId: shop.user.id,
    subject: 'Clasp loose on bangle',
    description: 'Customer requested tightening'
  });
  const listed = await crmService.listComplaints(shop.tenant.id);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].status, 'open');

  const resolved = await crmService.resolveComplaint(shop.tenant.id, cmp.id, {
    status: 'resolved',
    resolutionNotes: 'Soldered & polished free of charge'
  });
  assert.equal(resolved.status, 'resolved');
});

test('PR7: Platform backup snapshot computes real gzip byte size and SHA-256 checksum', async () => {
  harness.resetAll();
  const admin = await prisma.platformUser.create({
    data: { email: 'root@sakk.test', name: 'Root', password: 'hash', role: 'super_admin', isActive: true }
  });
  const snap = await platformService.createBackupSnapshot(admin.id, { scope: 'full_platform' });
  assert.equal(snap.status, 'completed');
  assert.ok(snap.sizeBytes > 50 && snap.sizeBytes < 16384, 'Expected real compressed byte count instead of synthetic 16KB floor');
  assert.match(snap.checksum, /^[a-f0-9]{64}$/);
});

test('PR8: Bounded chunk aggregation (Trial Balance, GSTR-1 & Export) works cleanly across >500 entries', async () => {
  harness.resetAll();
  const plan = await prisma.subscriptionPlan.create({
    data: { code: 'growth', name: 'Growth', monthlyPrice: 2499, maxBranches: 3, maxUsers: 25, isActive: true, features: ['accounting'] }
  });
  const shop = await tenantService.registerShopTenant({
    businessName: 'Scale Jewellers',
    ownerName: 'ScaleOwner',
    ownerEmail: 'scale@jewel.com',
    ownerPhone: '9833330001',
    password: 'Password@123',
    planCode: plan.code
  });

  // Insert 620 balanced accounting entry pairs (1,240 rows > 1,000 chunk size)
  const batch = [];
  for (let i = 0; i < 620; i += 1) {
    batch.push({
      tenantId: shop.tenant.id,
      storeId: shop.primaryBranch.id,
      voucherType: 'SALES',
      voucherNumber: `JV-${i}`,
      accountCode: '1001_CASH',
      accountName: 'Cash In Hand',
      debit: 100,
      credit: 0,
      entryDate: new Date()
    });
    batch.push({
      tenantId: shop.tenant.id,
      storeId: shop.primaryBranch.id,
      voucherType: 'SALES',
      voucherNumber: `JV-${i}`,
      accountCode: '4001_SALES',
      accountName: 'Sales Revenue',
      debit: 0,
      credit: 100,
      entryDate: new Date()
    });
  }
  await prisma.accountingEntry.createMany({ data: batch });

  const tb = await accountingService.getTrialBalance(shop.tenant.id);
  assert.equal(tb.totalDebit, 62000);
  assert.equal(tb.totalCredit, 62000);
  assert.equal(tb.isBalanced, true);

  const exported = await tenantService.exportTenantData(shop.tenant.id);
  assert.equal(exported.exportMeta.limitPerCollection, 10000);
  assert.equal(exported.accountingEntries.length, 1240);

  const gstr1 = await reportsService.getGSTR1Report(shop.tenant.id);
  assert.ok(Array.isArray(gstr1.b2cs));
});

test('PR9: resolveBranchIdForTenant resolves primary store so document sequences stay atomic', async () => {
  harness.resetAll();
  const plan = await prisma.subscriptionPlan.create({
    data: { code: 'growth', name: 'Growth', monthlyPrice: 2499, maxBranches: 3, maxUsers: 25, isActive: true, features: ['pos'] }
  });
  const shop = await tenantService.registerShopTenant({
    businessName: 'Seq Jewels',
    ownerName: 'SeqOwner',
    ownerEmail: 'seq@jewel.com',
    ownerPhone: '9844440001',
    password: 'Password@123',
    planCode: plan.code
  });
  const resolved = await resolveBranchIdForTenant({ tenantId: shop.tenant.id, storeId: null });
  assert.equal(resolved, shop.primaryBranch.id);
  const seq1 = await nextBranchDocumentNumber({ tenantId: shop.tenant.id, storeId: resolved, docType: 'REPAIR', prefix: 'SQ-REP', padLength: 4 });
  const seq2 = await nextBranchDocumentNumber({ tenantId: shop.tenant.id, storeId: resolved, docType: 'REPAIR', prefix: 'SQ-REP', padLength: 4 });
  assert.notEqual(seq1, seq2);
  assert.ok(seq1.includes('-0001') && seq2.includes('-0002'));
});

test('PR10: Expense, COA, Journal Voucher & Bank Reconciliation full CRUD and balanced reversals', async () => {
  harness.resetAll();
  const plan = await prisma.subscriptionPlan.create({
    data: { code: 'growth', name: 'Growth', monthlyPrice: 2499, maxBranches: 3, maxUsers: 25, isActive: true, features: ['accounting'] }
  });
  const shop = await tenantService.registerShopTenant({
    businessName: 'Ledger Gold',
    ownerName: 'Lakshmi',
    ownerEmail: 'lakshmi@ledger.com',
    ownerPhone: '9855550001',
    password: 'Password@123',
    planCode: plan.code
  });

  await assert.rejects(
    () => expenseService.createExpense({ tenantId: shop.tenant.id, storeId: shop.primaryBranch.id, category: 'rent', amount: 0 }, shop.user.id),
    /positive/i
  );

  const exp = await expenseService.createExpense(
    { tenantId: shop.tenant.id, storeId: shop.primaryBranch.id, category: 'utility', amount: 1500, notes: 'Electricity bill' },
    shop.user.id
  );
  const expList = await expenseService.listExpenses(shop.tenant.id, { storeId: shop.primaryBranch.id });
  assert.equal(expList.total, 1);

  const updatedExp = await expenseService.updateExpense(shop.tenant.id, exp.id, { amount: 2000, notes: 'Revised bill' }, shop.user.id);
  assert.equal(Number(updatedExp.amount), 2000);

  const delExp = await expenseService.deleteExpense(shop.tenant.id, exp.id, shop.user.id);
  assert.equal(delExp.deleted, true);

  const tbAfterExpDel = await accountingService.getTrialBalance(shop.tenant.id);
  assert.equal(tbAfterExpDel.isBalanced, true);
  assert.equal(tbAfterExpDel.totalDebit, tbAfterExpDel.totalCredit);

  // COA update & system-account delete protection
  const customAcct = await accountingService.createAccount(shop.tenant.id, { code: '5099_TEA', name: 'Tea & Refreshments', type: 'EXPENSE' });
  const updatedAcct = await accountingService.updateAccount(shop.tenant.id, customAcct.id, { name: 'Pantry & Tea', isActive: false });
  assert.equal(updatedAcct.name, 'Pantry & Tea');
  const delAcct = await accountingService.deleteAccount(shop.tenant.id, customAcct.id);
  assert.equal(delAcct.deleted, true);

  const sysCash = (await accountingService.ensureDefaultChartOfAccounts(shop.tenant.id)).find((a) => a.code === '1001_CASH');
  await assert.rejects(() => accountingService.deleteAccount(shop.tenant.id, sysCash.id), /System accounts/i);

  // Journal Voucher list & reversal
  const jv = await accountingService.createJournalVoucher(
    shop.tenant.id,
    shop.primaryBranch.id,
    {
      voucherType: 'CONTRA',
      narration: 'Cash deposit to bank',
      lines: [
        { accountCode: '1002_BANK', debit: 5000, credit: 0 },
        { accountCode: '1001_CASH', debit: 0, credit: 5000 }
      ]
    },
    shop.user.id
  );
  const jvs = await accountingService.listJournalVouchers(shop.tenant.id);
  assert.equal(jvs.total, 1);
  const rev = await accountingService.reverseJournalVoucher(shop.tenant.id, jv.id, 'Entered twice', shop.user.id);
  assert.equal(rev.voucherNumber, `REV-${jv.voucherNumber}`);
  await assert.rejects(() => accountingService.reverseJournalVoucher(shop.tenant.id, jv.id, 'Again', shop.user.id), /already been reversed/i);

  // Bank statement entry delete protection after reconciliation
  const [b1, b2] = await accountingService.importBankStatements(shop.tenant.id, shop.primaryBranch.id, [
    { description: 'NEFT Receipt', debit: 0, credit: 5000 },
    { description: 'Duplicate row', debit: 0, credit: 5000 }
  ]);
  await accountingService.reconcileBankEntry(shop.tenant.id, b1.id, null);
  await assert.rejects(() => accountingService.deleteBankStatementEntry(shop.tenant.id, b1.id), /Reconciled/i);
  const delBank = await accountingService.deleteBankStatementEntry(shop.tenant.id, b2.id);
  assert.equal(delBank.deleted, true);
});

test('PR11: Manufacturing Karigar & Job Card CRUD plus cancel material return to RawMetalStock', async () => {
  harness.resetAll();
  const plan = await prisma.subscriptionPlan.create({
    data: { code: 'growth', name: 'Growth', monthlyPrice: 2499, maxBranches: 3, maxUsers: 25, isActive: true, features: ['accounting'] }
  });
  const shop = await tenantService.registerShopTenant({
    businessName: 'Artisan Jewels',
    ownerName: 'Kiran',
    ownerEmail: 'kiran@artisan.com',
    ownerPhone: '9866660001',
    password: 'Password@123',
    planCode: plan.code
  });
  await procurementExtrasService.recordRawMetalPurchase(
    shop.tenant.id,
    shop.primaryBranch.id,
    { metalType: 'Gold', purity: '22K', weightGrams: 50, ratePerGram: 7000 },
    shop.user.id
  );

  const karigar = await manufacturingService.createKarigar(shop.tenant.id, { name: 'Ramesh Karigar', phone: '9877770001', defaultWastagePct: 2.0 });
  const kFetched = await manufacturingService.getKarigarById(shop.tenant.id, karigar.id);
  assert.equal(kFetched.name, 'Ramesh Karigar');
  const kUpdated = await manufacturingService.updateKarigar(shop.tenant.id, karigar.id, { specialization: 'kundan' });
  assert.equal(kUpdated.specialization, 'kundan');

  const mfo = await manufacturingService.createJobCard(
    shop.tenant.id,
    shop.primaryBranch.id,
    { karigarId: karigar.id, designName: 'Kundan Choker', targetPurity: '22K', expectedGrossWeight: 20 },
    shop.user.id
  );
  await manufacturingService.issueMaterials(shop.tenant.id, mfo.id, { metalGrams: 20 }, shop.user.id);

  // Cannot remove karigar with active job card / gold balance
  await assert.rejects(() => manufacturingService.deleteKarigar(shop.tenant.id, karigar.id), /unsettled gold balance/i);

  const mfoUpdated = await manufacturingService.updateJobCard(shop.tenant.id, mfo.id, { notes: 'Urgent bridal piece' });
  assert.equal(mfoUpdated.notes, 'Urgent bridal piece');

  // Cancelling job card returns 20g back to RawMetalStock and settles karigar balance
  const cancelled = await manufacturingService.cancelJobCard(shop.tenant.id, mfo.id, 'Design dropped by client', shop.user.id);
  assert.equal(cancelled.status, 'cancelled');

  const rawList = await procurementExtrasService.listRawMetalStock(shop.tenant.id, shop.primaryBranch.id);
  assert.equal(Number(rawList[0].balanceGrams), 50);

  const deactivated = await manufacturingService.deleteKarigar(shop.tenant.id, karigar.id);
  assert.equal(deactivated.isActive, false);
});

test('PR12: Stock Audit, Showroom Counters, Stone Parcels & Raw Metal CRUD + guards', async () => {
  harness.resetAll();
  const plan = await prisma.subscriptionPlan.create({
    data: { code: 'growth', name: 'Growth', monthlyPrice: 2499, maxBranches: 3, maxUsers: 25, isActive: true, features: ['pos', 'accounting'] }
  });
  const shop = await tenantService.registerShopTenant({
    businessName: 'Counter Jewels',
    ownerName: 'Sita',
    ownerEmail: 'sita@counter.com',
    ownerPhone: '9877770002',
    password: 'Password@123',
    planCode: plan.code
  });

  // Stock Audit detail & cancel
  const audit = await stockAuditService.startStockAudit(shop.tenant.id, shop.primaryBranch.id, shop.user.id, 'Monthly check');
  const auditDetail = await stockAuditService.getStockAuditById(shop.tenant.id, audit.id);
  assert.equal(auditDetail.id, audit.id);
  const auditCancelled = await stockAuditService.cancelStockAudit(shop.tenant.id, audit.id);
  assert.equal(auditCancelled.deleted, true);

  // Showroom Counters CRUD + open session guard
  const counter = await counterMetalService.createCounter(shop.tenant.id, shop.primaryBranch.id, { code: 'C1', name: 'Bridal Desk' });
  const cUpdated = await counterMetalService.updateCounter(shop.tenant.id, counter.id, { name: 'VIP Bridal Desk' });
  assert.equal(cUpdated.name, 'VIP Bridal Desk');
  const session = await counterMetalService.openCounterSession(shop.tenant.id, shop.primaryBranch.id, counter.id, shop.user.id, 10000);
  await assert.rejects(() => counterMetalService.deleteCounter(shop.tenant.id, counter.id), /Close active counter shift/i);
  await counterMetalService.closeCounterSession(shop.tenant.id, session.id, { closingCash: 10000 });
  const sessions = await counterMetalService.listCounterSessions(shop.tenant.id, shop.primaryBranch.id, 'closed');
  assert.equal(sessions.length, 1);
  const cDel = await counterMetalService.deleteCounter(shop.tenant.id, counter.id);
  assert.equal(cDel.deleted, true);

  // Loose Stone Parcel & Raw Metal adjustments
  const parcel = await procurementExtrasService.createStoneParcel(
    shop.tenant.id,
    { storeId: shop.primaryBranch.id, lotNumber: 'LOT-DIA-1', totalCarats: 10, costPerCarat: 25000 },
    shop.user.id
  );
  const pUpdated = await procurementExtrasService.updateStoneParcel(shop.tenant.id, parcel.id, { certification: 'IGI' });
  assert.equal(pUpdated.certification, 'IGI');
  await procurementExtrasService.consumeStoneParcel(shop.tenant.id, parcel.id, 2);
  await assert.rejects(() => procurementExtrasService.deleteStoneParcel(shop.tenant.id, parcel.id), /carats have been consumed/i);

  const raw = await procurementExtrasService.recordRawMetalPurchase(
    shop.tenant.id,
    shop.primaryBranch.id,
    { metalType: 'Gold', purity: '24K', weightGrams: 10, ratePerGram: 7500 },
    shop.user.id
  );
  await assert.rejects(() => procurementExtrasService.adjustRawMetalStock(shop.tenant.id, raw.id, { adjustmentGrams: -15 }, shop.user.id), /Insufficient raw metal/i);
  const rawAdj = await procurementExtrasService.adjustRawMetalStock(shop.tenant.id, raw.id, { adjustmentGrams: -0.5, reason: 'Sample assay cut' }, shop.user.id);
  assert.equal(Number(rawAdj.balanceGrams), 9.5);
});

test('PR13: CRM appointment CRUD + RBAC/Subscription guards + Frontend/Backend route zero mismatch', async () => {
  harness.resetAll();
  const plan = await prisma.subscriptionPlan.create({
    data: { code: 'growth', name: 'Growth', monthlyPrice: 2499, maxBranches: 3, maxUsers: 25, isActive: true, features: ['crm'] }
  });
  const shop = await tenantService.registerShopTenant({
    businessName: 'Appoint Jewels',
    ownerName: 'Arjun',
    ownerEmail: 'arjun@appoint.com',
    ownerPhone: '9888880001',
    password: 'Password@123',
    planCode: plan.code
  });
  const appt = await crmService2.createAppointment(shop.tenant.id, shop.primaryBranch.id, {
    customerId: shop.user.id,
    purpose: 'Polki Set Viewing',
    scheduledAt: new Date(Date.now() + 86400000).toISOString()
  });
  const apptUpd = await crmService2.updateAppointment(shop.tenant.id, appt.id, { status: 'completed', notes: 'Purchased' });
  assert.equal(apptUpd.status, 'completed');
  const apptDel = await crmService2.deleteAppointment(shop.tenant.id, appt.id);
  assert.equal(apptDel.deleted, true);

  // Verify middleware guards exist in routes
  const root = path.resolve(__dirname, '..', '..');
  const userRoutesSrc = fs.readFileSync(path.join(root, 'backend/modules/user/user.routes.js'), 'utf8');
  assert.ok(userRoutesSrc.includes('checkPermission(PERMISSIONS.CUSTOMER_VIEW)'));
  const auditRoutesSrc = fs.readFileSync(path.join(root, 'backend/modules/audit/audit.routes.js'), 'utf8');
  assert.ok(auditRoutesSrc.includes('requireActiveSubscription'));
  const branchRoutesSrc = fs.readFileSync(path.join(root, 'backend/modules/branch/branch.routes.js'), 'utf8');
  assert.ok(branchRoutesSrc.includes("router.delete(\n  '/:branchId'") || branchRoutesSrc.includes("router.delete('/:branchId'"));
});

test('PR14: Simultaneous stock decrement prevents double-selling the same stock=1 item', async () => {
  harness.resetAll();
  const plan = await prisma.subscriptionPlan.create({
    data: { code: 'growth', name: 'Growth', monthlyPrice: 2499, maxBranches: 3, maxUsers: 25, isActive: true, features: ['pos'] }
  });
  const shop = await tenantService.registerShopTenant({
    businessName: 'Concurrency Jewels',
    ownerName: 'Vikram',
    ownerEmail: 'vikram@conc.com',
    ownerPhone: '9899990001',
    password: 'Password@123',
    planCode: plan.code
  });
  const cat = await prisma.category.create({ data: { tenantId: shop.tenant.id, name: 'Rings', slug: 'rings' } });
  const prod = await prisma.product.create({
    data: { tenantId: shop.tenant.id, storeId: shop.primaryBranch.id, categoryId: cat.id, sku: 'SOL-001', name: 'Solitaire Ring', price: 95000, stock: 1, status: 'active' }
  });

  const results = await Promise.allSettled([
    inventoryService.updateStock(prod.id, -1, { type: 'sale', tenantId: shop.tenant.id, storeId: shop.primaryBranch.id, performedBy: shop.user.id }),
    inventoryService.updateStock(prod.id, -1, { type: 'sale', tenantId: shop.tenant.id, storeId: shop.primaryBranch.id, performedBy: shop.user.id })
  ]);
  const fulfilled = results.filter((r) => r.status === 'fulfilled');
  const rejected = results.filter((r) => r.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.match(rejected[0].reason.message, /Insufficient stock/i);
  const after = await prisma.product.findFirst({ where: { id: prod.id } });
  assert.equal(after.stock, 0);
});

test('PR15: POS online payment posts balanced 1002_BANK debit and rejects client skipCreditMemoOtp bypass', async () => {
  harness.resetAll();
  const plan = await prisma.subscriptionPlan.create({
    data: { code: 'growth', name: 'Growth', monthlyPrice: 2499, maxBranches: 3, maxUsers: 25, isActive: true, features: ['pos', 'credit_memos'] }
  });
  const shop = await tenantService.registerShopTenant({
    businessName: 'OnlinePay Jewels',
    ownerName: 'Dev',
    ownerEmail: 'dev@onlinepay.com',
    ownerPhone: '9899990002',
    password: 'Password@123',
    planCode: plan.code
  });
  const cat = await prisma.category.create({ data: { tenantId: shop.tenant.id, name: 'Chains', slug: 'chains' } });
  const prod = await prisma.product.create({
    data: { tenantId: shop.tenant.id, storeId: shop.primaryBranch.id, categoryId: cat.id, sku: 'CHN-1', name: 'Gold Chain', price: 50000, finalPrice: 50000, stock: 5, status: 'active' }
  });

  const order = await posOrderService.createOrder({
    tenantId: shop.tenant.id,
    storeId: shop.primaryBranch.id,
    shop_id: shop.primaryBranch.shop_id,
    customerId: shop.user.id,
    billedBy: shop.user.id,
    paymentMethod: 'online',
    payments: [{ method: 'online', amount: 50000, referenceId: 'TXN123456' }],
    subTotal: 50000,
    totalGST: 0,
    grandTotal: 50000,
    items: [{ productId: prod.id, quantity: 1, price: 50000, totalAmount: 50000 }]
  });
  assert.ok(order.id);
  const tb = await accountingService.getTrialBalance(shop.tenant.id);
  assert.equal(tb.isBalanced, true);
  const bankAcct = tb.accounts.find((a) => a.accountCode === '1002_BANK');
  assert.ok(bankAcct && bankAcct.debit > 0, 'Online payment must debit 1002_BANK');

  // Verify skipCreditMemoOtp cannot bypass OTP check
  const memo = await prisma.creditMemo.create({
    data: {
      tenantId: shop.tenant.id,
      memoId: 'CM-TEST-01',
      customerId: shop.user.id,
      originalAmount: 10000,
      balance: 10000,
      paymentMethod: 'cash',
      status: 'active'
    }
  });
  await assert.rejects(
    () => posOrderService.createOrder({
      tenantId: shop.tenant.id,
      storeId: shop.primaryBranch.id,
      shop_id: shop.primaryBranch.shop_id,
      customerId: shop.user.id,
      billedBy: shop.user.id,
      skipCreditMemoOtp: true,
      paymentMethod: 'credit_memo',
      payments: [{ method: 'credit_memo', amount: 10000, referenceId: memo.memoId, skipOtp: true }],
      items: [{ productId: prod.id, quantity: 1, price: 50000 }]
    }),
    /OTP verification is required/i
  );
});

test('PR16: Webhooks verify HMAC cleanly using req.rawBody buffer even when req.body is pre-parsed object', async () => {
  harness.resetAll();
  const prevSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
  process.env.RAZORPAY_WEBHOOK_SECRET = 'wh_test_secret_123';
  try {
    const payloadObj = { event: 'payment.captured', payload: { payment: { entity: { id: 'pay_wh_1', order_id: 'order_wh_missing' } } } };
    const rawStr = JSON.stringify(payloadObj);
    const sig = crypto.createHmac('sha256', 'wh_test_secret_123').update(rawStr).digest('hex');

    const res1 = createMockRes();
    await razorpayWebhook.handleWebhook(
      { headers: { 'x-razorpay-signature': sig }, body: payloadObj, rawBody: Buffer.from(rawStr, 'utf8') },
      res1
    );
    assert.equal(res1.getOut().statusCode, 200);
    assert.equal(res1.getOut().body.status, 'ok');

    const res2 = createMockRes();
    let nextErr = null;
    await subscriptionController.webhook(
      { headers: { 'x-razorpay-signature': sig, 'x-razorpay-event-id': 'evt_raw_1' }, body: payloadObj, rawBody: Buffer.from(rawStr, 'utf8') },
      res2,
      (err) => { nextErr = err; }
    );
    assert.equal(nextErr, null);
    assert.equal(res2.getOut().statusCode, 200);
  } finally {
    if (prevSecret === undefined) delete process.env.RAZORPAY_WEBHOOK_SECRET;
    else process.env.RAZORPAY_WEBHOOK_SECRET = prevSecret;
  }
});

test('PR17: Scheme installment & Repair delivery post balanced AccountingEntry rows', async () => {
  harness.resetAll();
  const plan = await prisma.subscriptionPlan.create({
    data: { code: 'growth', name: 'Growth', monthlyPrice: 2499, maxBranches: 3, maxUsers: 25, isActive: true, features: ['schemes', 'repairs', 'accounting'] }
  });
  const shop = await tenantService.registerShopTenant({
    businessName: 'GL Complete Jewels',
    ownerName: 'Meena',
    ownerEmail: 'meena@gl.com',
    ownerPhone: '9899990003',
    password: 'Password@123',
    planCode: plan.code
  });
  await prisma.schemeGoldRate.create({
    data: { tenantId: shop.tenant.id, metal: 'gold', purity: '22K', ratePerGram: 7000 }
  });

  const enrolled = await schemeService.enrollCustomer({
    customerId: shop.user.id,
    tenantId: shop.tenant.id,
    storeId: shop.primaryBranch.id,
    shop_id: shop.primaryBranch.shop_id,
    schemeType: 'GOLD',
    purity: '22K',
    monthlyInstallment: 5000,
    totalMonths: 11,
    panNumber: 'ABCDE1234F',
    aadharNumber: '123412341234',
    agreedTerms: true,
    performedBy: shop.user.id
  });
  await schemeService.recordInstallment(
    enrolled.id,
    { tenantId: shop.tenant.id, storeId: shop.primaryBranch.id, amount: 5000, method: 'upi', transactionId: 'UPIREF9001', shop_id: shop.primaryBranch.shop_id },
    shop.user.id,
    'admin'
  );

  // Create repair & mark delivered with Rs 1200 actualCost
  const repairReq = {
    body: { customer: shop.user.id, items: [{ description: 'Chain solder', weight: 10 }], estimatedCost: 1200 },
    user: shop.user,
    tenantId: shop.tenant.id,
    branchId: shop.primaryBranch.id,
    shopCode: shop.primaryBranch.shop_id
  };
  const rCreateRes = createMockRes();
  await repairController.createRepair(repairReq, rCreateRes, (e) => { if (e) throw e; });
  const createdRepair = rCreateRes.getOut().body.data;

  const rUpdRes = createMockRes();
  await repairController.updateRepair(
    { params: { id: createdRepair.id }, body: { status: 'delivered', actualCost: 1200, paymentMethod: 'cash' }, user: shop.user, tenantId: shop.tenant.id },
    rUpdRes,
    (e) => { if (e) throw e; }
  );
  assert.equal(rUpdRes.getOut().statusCode, 200);

  const tb = await accountingService.getTrialBalance(shop.tenant.id);
  assert.equal(tb.isBalanced, true);
  assert.ok(tb.accounts.some((a) => a.accountCode === '2100_CUSTOMER_ADVANCE' && a.credit >= 5000));
  assert.ok(tb.accounts.some((a) => a.accountCode === '4100_REPAIR_SERVICE' && a.credit === 1200));
});

test('PR18: Perpetual COGS on POS Sale/Return & Manufacturing WIP GL post balanced Trial Balance', async () => {
  harness.resetAll();
  const plan = await prisma.subscriptionPlan.create({
    data: { code: 'growth', name: 'Growth', monthlyPrice: 2499, maxBranches: 3, maxUsers: 25, isActive: true, features: ['pos', 'manufacturing', 'accounting'] }
  });
  const shop = await tenantService.registerShopTenant({
    businessName: 'WIP COGS Jewels',
    ownerName: 'Vikram',
    ownerEmail: 'vikram@wipcogs.com',
    ownerPhone: '9899990004',
    password: 'Password@123',
    planCode: plan.code
  });
  const cat = await prisma.category.create({ data: { tenantId: shop.tenant.id, name: 'Bangles', slug: 'bangles-wip' } });
  await prisma.rawMetalStock.create({
    data: { tenantId: shop.tenant.id, storeId: shop.primaryBranch.id, metalType: 'Gold', purity: '22K', balanceGrams: 50, avgCostPerGram: 6000 }
  });
  const karigar = await manufacturingService.createKarigar(shop.tenant.id, { name: 'Raju Karigar', phone: '9888811111', labourRatePerGram: 500 });
  const mfo = await manufacturingService.createJobCard(shop.tenant.id, shop.primaryBranch.id, {
    karigarId: karigar.id,
    designName: 'Temple Bangle',
    categoryId: cat.id,
    targetPurity: '22K',
    expectedGrossWeight: 20,
    expectedWastagePct: 5
  }, shop.user.id);

  await manufacturingService.issueMaterials(shop.tenant.id, mfo.id, { metalGrams: 20, metalPurity: '22K' }, shop.user.id);
  const completedMfo = await manufacturingService.receiveFinishedGoods(shop.tenant.id, mfo.id, {
    receivedNetGrams: 19.5,
    scrapReturnedGrams: 0,
    sku: 'TB-WIP-01',
    sellingPrice: 150000
  }, shop.user.id);
  assert.ok(completedMfo.finishedProductId);

  const saleOrder = await posOrderService.createOrder({
    tenantId: shop.tenant.id,
    storeId: shop.primaryBranch.id,
    shop_id: shop.primaryBranch.shop_id,
    customerId: shop.user.id,
    billedBy: shop.user.id,
    payments: [{ method: 'upi', amount: 150000, referenceId: 'UPIWIP1' }],
    subTotal: 150000,
    totalGST: 0,
    grandTotal: 150000,
    items: [{ productId: completedMfo.finishedProductId, quantity: 1, price: 150000, totalAmount: 150000 }]
  });
  assert.ok(saleOrder.id);

  const tbAfterSale = await accountingService.getTrialBalance(shop.tenant.id);
  assert.equal(tbAfterSale.isBalanced, true);
  const wipAcct = tbAfterSale.accounts.find((a) => a.accountCode === '1320_WIP_MANUFACTURING');
  assert.ok(wipAcct && wipAcct.debit === 120000 && wipAcct.credit === 120000, 'WIP account must clear cleanly on completion');
  const cogsAcct = tbAfterSale.accounts.find((a) => a.accountCode === '5200_COGS');
  assert.ok(cogsAcct && cogsAcct.debit > 120000, 'COGS debit must equal metal + labour cost basis');

  await posOrderService.processReturn(saleOrder.id, {
    refundMethod: 'bank',
    items: [{ productId: completedMfo.finishedProductId, quantity: 1, reason: 'Size issue' }]
  }, shop.user.id, shop.tenant.id);

  const tbAfterReturn = await accountingService.getTrialBalance(shop.tenant.id);
  assert.equal(tbAfterReturn.isBalanced, true);
  const cogsAfterReturn = tbAfterReturn.accounts.find((a) => a.accountCode === '5200_COGS');
  assert.equal(Number(cogsAfterReturn.debit), Number(cogsAfterReturn.credit), 'Returned item must fully reverse COGS');
});

test('PR19: LooseStoneParcel 4C+Origin+Fluorescence+Measurements & Opening+Received-Issued=Closing reconciliation', async () => {
  harness.resetAll();
  const plan = await prisma.subscriptionPlan.create({
    data: { code: 'growth', name: 'Growth', monthlyPrice: 2499, maxBranches: 3, maxUsers: 25, isActive: true, features: ['inventory', 'procurement'] }
  });
  const shop = await tenantService.registerShopTenant({
    businessName: 'Diamond Cut Jewels',
    ownerName: 'Riya',
    ownerEmail: 'riya@diamondcut.com',
    ownerPhone: '9899990005',
    password: 'Password@123',
    planCode: plan.code
  });

  const parcel = await procurementExtrasService.createStoneParcel(shop.tenant.id, {
    storeId: shop.primaryBranch.id,
    lotNumber: 'LOT-LG-01',
    stoneType: 'Diamond',
    stoneOrigin: 'LAB_GROWN',
    cut: 'Ideal',
    color: 'D',
    clarity: 'VVS1',
    fluorescence: 'Faint',
    measurements: '6.50 x 6.52 x 4.01 mm',
    certification: 'IGI',
    totalCarats: 10,
    costPerCarat: 18000
  }, shop.user.id);

  assert.equal(parcel.stoneOrigin, 'LAB_GROWN');
  assert.equal(parcel.fluorescence, 'Faint');
  assert.equal(Number(parcel.openingCarats), 10);

  await procurementExtrasService.updateStoneParcel(shop.tenant.id, parcel.id, { receiveCarats: 2.5 });
  await procurementExtrasService.consumeStoneParcel(shop.tenant.id, parcel.id, 3.25);

  const recon = await procurementExtrasService.reconcileStoneParcels(shop.tenant.id, shop.primaryBranch.id);
  assert.equal(recon.summary.allBalanced, true);
  assert.equal(recon.summary.openingCarats, 10);
  assert.equal(recon.summary.receivedCarats, 2.5);
  assert.equal(recon.summary.issuedCarats, 3.25);
  assert.equal(recon.summary.closingCarats, 9.25);
});

test('PR20: DesignMaster CAD/BOM, Multi-Karigar Transfer, Operation Costing & Job-Work Challan flow', async () => {
  harness.resetAll();
  const plan = await prisma.subscriptionPlan.create({
    data: { code: 'growth', name: 'Growth', monthlyPrice: 2499, maxBranches: 3, maxUsers: 25, isActive: true, features: ['manufacturing', 'accounting'] }
  });
  const shop = await tenantService.registerShopTenant({
    businessName: 'Artisan Forge Jewels',
    ownerName: 'Karan',
    ownerEmail: 'karan@forge.com',
    ownerPhone: '9899990006',
    password: 'Password@123',
    planCode: plan.code
  });
  await prisma.rawMetalStock.create({
    data: { tenantId: shop.tenant.id, storeId: shop.primaryBranch.id, metalType: 'Gold', purity: '22K', balanceGrams: 50, avgCostPerGram: 6000 }
  });

  const design = await manufacturingService.createDesignMaster(shop.tenant.id, {
    designCode: 'DSN-CHOKER-01',
    designName: 'Royal Bridal Choker',
    cadFormat: '3DM',
    cadFileUrl: 's3://cad/choker-01.3dm',
    targetPurity: '22K',
    expectedGrossWeight: 30,
    expectedWastagePct: 3,
    bomItems: [{ materialType: 'Gold', spec: '22K', qtyGrams: 30, estimatedCost: 180000 }],
    operationRates: { casting: 1500, setting: 2500 }
  });
  assert.equal(design.cadFormat, '3DM');

  const k1 = await manufacturingService.createKarigar(shop.tenant.id, { name: 'Karigar A', phone: '9811100001', specialization: 'casting' });
  const k2 = await manufacturingService.createKarigar(shop.tenant.id, { name: 'Karigar B', phone: '9811100002', specialization: 'polishing' });

  const job = await manufacturingService.createJobCard(shop.tenant.id, shop.primaryBranch.id, {
    karigarId: k1.id,
    designMasterId: design.id
  }, shop.user.id);
  assert.equal(job.designMasterId, design.id);

  await manufacturingService.issueMaterials(shop.tenant.id, job.id, { metalGrams: 20 }, shop.user.id);
  await manufacturingService.recordOperationCost(shop.tenant.id, job.id, { stage: 'casting', amount: 1500 }, shop.user.id);

  const transferred = await manufacturingService.transferJobCardKarigar(shop.tenant.id, job.id, {
    toKarigarId: k2.id,
    transferGrams: 20,
    stage: 'polishing',
    notes: 'Casting done, sending to polishing'
  }, shop.user.id);
  assert.equal(transferred.karigarId, k2.id);
  assert.equal(transferred.currentStage, 'polishing');

  const k1After = await manufacturingService.getKarigarById(shop.tenant.id, k1.id);
  const k2After = await manufacturingService.getKarigarById(shop.tenant.id, k2.id);
  assert.equal(Number(k1After.metalBalanceGrams), 0);
  assert.ok(Number(k2After.metalBalanceGrams) > 18); // 20g * 22/24 = 18.333g

  const challan = await manufacturingService.getJobWorkChallan(shop.tenant.id, job.id);
  assert.match(challan.challanNumber, /^JWC-/);
  assert.equal(challan.designMaster.designCode, 'DSN-CHOKER-01');
  assert.equal(challan.operationCosts.casting, 1500);

  const tb = await accountingService.getTrialBalance(shop.tenant.id);
  assert.equal(tb.isBalanced, true);
});

test('PR21: BIS Hallmarking AHC Challan rejects invalid HUIDs, validates Gold/Silver 6-char HUID, prevents duplicates & posts fee GL', async () => {
  harness.resetAll();
  const plan = await prisma.subscriptionPlan.create({
    data: { code: 'growth', name: 'Growth', monthlyPrice: 2499, maxBranches: 3, maxUsers: 25, isActive: true, features: ['inventory', 'accounting'] }
  });
  const shop = await tenantService.registerShopTenant({
    businessName: 'BIS Certified Jewels',
    ownerName: 'Neha',
    ownerEmail: 'neha@bis.com',
    ownerPhone: '9899990007',
    password: 'Password@123',
    planCode: plan.code
  });
  const cat = await prisma.category.create({ data: { tenantId: shop.tenant.id, name: 'Silverwear', slug: 'silverwear' } });
  const silverPayal = await prisma.product.create({
    data: {
      tenantId: shop.tenant.id,
      storeId: shop.primaryBranch.id,
      categoryId: cat.id,
      sku: 'SLV-01',
      name: '925 Silver Payal',
      price: 8500,
      finalPrice: 8500,
      stock: 1,
      status: 'active',
      metalDetails: { metalType: 'Silver', purity: '92.5', grossWeight: 60, netWeight: 60 }
    }
  });

  const batch = await hallmarkingService.createHallmarkBatch(shop.tenant.id, shop.primaryBranch.id, {
    ahcName: 'Mumbai BIS Assay Centre',
    ahcLicenseNo: 'BIS/WR/AHC-409',
    metalType: 'Silver',
    productIds: [silverPayal.id]
  }, shop.user.id);
  assert.match(batch.challanNumber, /^AHC-/);

  // Reject invalid non-6-char HUID
  await assert.rejects(
    () => hallmarkingService.completeHallmarkBatch(shop.tenant.id, batch.id, {
      items: [{ productId: silverPayal.id, huid: 'BAD-99' }]
    }, shop.user.id),
    /Invalid BIS HUID/i
  );

  // Accept valid 6-char alphanumeric Silver HUID + photo proof + Rs 300 fee
  const completed = await hallmarkingService.completeHallmarkBatch(shop.tenant.id, batch.id, {
    items: [{ productId: silverPayal.id, huid: 'sl925a', photoUrl: 's3://huid/sl925a.jpg' }],
    hallmarkingFee: 300,
    feePaymentMethod: 'cash'
  }, shop.user.id);
  assert.equal(completed.status, 'hallmarked');

  const check = await hallmarkingService.verifyProductHuid(shop.tenant.id, 'SL925A');
  assert.equal(check.formatValid, true);
  assert.equal(check.ahcVerified, true);
  assert.equal(check.ahcLicenseNo, 'BIS/WR/AHC-409');

  const tb = await accountingService.getTrialBalance(shop.tenant.id);
  assert.equal(tb.isBalanced, true);
});

test('PR22: Approval/Layaway Memos hold stock -> return/convert to POSOrder & Gift Voucher redeems with balanced GL', async () => {
  harness.resetAll();
  const plan = await prisma.subscriptionPlan.create({
    data: { code: 'growth', name: 'Growth', monthlyPrice: 2499, maxBranches: 3, maxUsers: 25, isActive: true, features: ['pos', 'inventory', 'accounting'] }
  });
  const shop = await tenantService.registerShopTenant({
    businessName: 'Regal Showroom',
    ownerName: 'Sonal',
    ownerEmail: 'sonal@regal.com',
    ownerPhone: '9899990008',
    password: 'Password@123',
    planCode: plan.code
  });
  const cat = await prisma.category.create({ data: { tenantId: shop.tenant.id, name: 'Sets', slug: 'sets' } });
  const necklace = await prisma.product.create({
    data: { tenantId: shop.tenant.id, storeId: shop.primaryBranch.id, categoryId: cat.id, sku: 'NK-99', name: 'Kundan Set', price: 100000, finalPrice: 100000, stock: 2, status: 'active' }
  });

  // 1. Issue Gift Voucher of Rs 15,000
  const gv = await showroomFlowsService.issueGiftVoucher(shop.tenant.id, shop.primaryBranch.id, {
    code: 'GV-DIWALI26',
    recipientName: 'Priya',
    amount: 15000,
    paymentMethod: 'upi'
  }, shop.user.id);
  assert.equal(Number(gv.remainingBalance), 15000);

  // 2. Issue Layaway Memo with Rs 25,000 advance holding 1 piece
  const layaway = await showroomFlowsService.createShowroomMemo(shop.tenant.id, shop.primaryBranch.id, {
    memoType: 'LAYAWAY',
    customerId: shop.user.id,
    partyName: 'Priya Bridal',
    advanceAmount: 25000,
    items: [{ productId: necklace.id, quantity: 1, unitPrice: 100000 }]
  }, shop.user.id);
  assert.match(layaway.memoNumber, /LAY-/);

  const afterHold = await prisma.product.findFirst({ where: { id: necklace.id } });
  assert.equal(afterHold.stock, 1);
  assert.equal(afterHold.internalState, 'RESERVED_LAYAWAY');

  // 3. Convert Layaway to POS Bill applying Rs 25,000 advance + Rs 15,000 Gift Voucher + Rs 60,000 Cash
  const conv = await showroomFlowsService.convertMemoToSale(shop.tenant.id, layaway.id, {
    customerId: shop.user.id,
    payments: [
      { method: 'gift_voucher', referenceId: 'GV-DIWALI26', amount: 15000 },
      { method: 'cash', amount: 60000 }
    ]
  }, shop.user.id);
  assert.ok(conv.posOrder.id);

  const gvAfter = await prisma.giftVoucher.findFirst({ where: { id: gv.id } });
  assert.equal(Number(gvAfter.remainingBalance), 0);
  assert.equal(gvAfter.status, 'redeemed');

  const tb = await accountingService.getTrialBalance(shop.tenant.id);
  assert.equal(tb.isBalanced, true);
});

test('PR23: Wholesale B2B credit limit, Unfixed Rate Purchase -> Rate Fixation -> Mixed Cash+Gold Settlement & Dual-Gold Recon', async () => {
  harness.resetAll();
  const plan = await prisma.subscriptionPlan.create({
    data: { code: 'growth', name: 'Growth', monthlyPrice: 2499, maxBranches: 3, maxUsers: 25, isActive: true, features: ['procurement', 'accounting'] }
  });
  const shop = await tenantService.registerShopTenant({
    businessName: 'Bharat Bullion & Wholesale',
    ownerName: 'Mahesh',
    ownerEmail: 'mahesh@bullion.com',
    ownerPhone: '9899990009',
    password: 'Password@123',
    planCode: plan.code
  });
  const vendor = await prisma.vendor.create({
    data: { tenantId: shop.tenant.id, name: 'MMTC PAMP Refiners', phone: '9800012345' }
  });
  const dealer = await wholesaleContractsService.createWholesaleDealer(shop.tenant.id, {
    businessName: 'Jaipur Gems Wholesalers',
    phone: '9800054321',
    tier: 'PLATINUM',
    makingSlabPct: 3.5,
    creditLimitInr: 500000,
    creditLimitGrams: 50
  });

  // 1. Unfixed 24K Bullion Purchase (100g unfixed) -> enters RawMetalStock + open contract
  const ufp = await wholesaleContractsService.createMetalContract(shop.tenant.id, shop.primaryBranch.id, {
    contractType: 'UNFIXED_PURCHASE',
    vendorId: vendor.id,
    metalType: 'Gold',
    purity: '24K',
    grossGrams: 100
  }, shop.user.id);
  assert.equal(ufp.status, 'open');

  // Verify Dual Physical vs Fine-Gold Recon reflects 100g physical & 100g unfixed liability
  const reconMid = await reportsService.getDualInventoryReconciliation(shop.tenant.id, shop.primaryBranch.id);
  assert.equal(reconMid.physicalInventory.rawMetalBalanceGrams, 100);
  assert.equal(reconMid.fineGoldLedger24K.unfixedPurchasePayableFineGrams, 100);

  // 2. Partial Rate Fixation: lock 40g @ Rs 7,500/g = Rs 3,00,000
  const fixed1 = await wholesaleContractsService.fixContractRate(shop.tenant.id, ufp.id, {
    gramsToFix: 40,
    ratePerGram: 7500
  }, shop.user.id);
  assert.equal(fixed1.status, 'partially_fixed');
  assert.equal(Number(fixed1.totalValueInr), 300000);

  // 3. Mixed Cash (Rs 3,00,000 NEFT) + Fine Gold (60g) Settlement closes contract completely
  const settled = await wholesaleContractsService.settleMetalContract(shop.tenant.id, ufp.id, {
    cashAmount: 300000,
    metalGrams: 60,
    metalPurity: '24K',
    paymentMethod: 'neft',
    utrNumber: 'NEFTBULLION01'
  }, shop.user.id);
  assert.equal(settled.status, 'settled');

  // 4. B2B Dealer Credit Limit guard blocks sale exceeding 50g limit
  await assert.rejects(
    () => wholesaleContractsService.createMetalContract(shop.tenant.id, shop.primaryBranch.id, {
      contractType: 'UNFIXED_SALE',
      dealerId: dealer.id,
      metalType: 'Gold',
      purity: '24K',
      grossGrams: 60
    }, shop.user.id),
    /credit limit/i
  );

  const tb = await accountingService.getTrialBalance(shop.tenant.id);
  assert.equal(tb.isBalanced, true);
});

test('PR24: HR Attendance, Leave Review, SalesTarget Live Attainment, Payroll GL & Platform Backup Restore Verification', async () => {
  harness.resetAll();
  const plan = await prisma.subscriptionPlan.create({
    data: { code: 'growth', name: 'Growth', monthlyPrice: 2499, maxBranches: 3, maxUsers: 25, isActive: true, features: ['pos', 'accounting'] }
  });
  const shop = await tenantService.registerShopTenant({
    businessName: 'Heritage Jewellers HR',
    ownerName: 'Deepak',
    ownerEmail: 'deepak@heritage.com',
    ownerPhone: '9899990010',
    password: 'Password@123',
    planCode: plan.code
  });
  const pUser = await prisma.platformUser.create({
    data: { name: 'Root', email: 'root@sakk.in', passwordHash: 'hashed:x', role: 'platform_super_admin' }
  });

  // 1. Attendance & Leave Workflow
  const today = new Date().toISOString().slice(0, 10);
  const month = today.slice(0, 7);
  const att = await hrPayrollService.markAttendance(shop.tenant.id, shop.primaryBranch.id, {
    userId: shop.user.id,
    date: today,
    status: 'present'
  });
  assert.equal(att.status, 'present');

  const leave = await hrPayrollService.requestLeave(shop.tenant.id, shop.user.id, {
    leaveType: 'casual',
    startDate: today,
    endDate: today,
    reason: 'Family event'
  });
  const approved = await hrPayrollService.reviewLeave(shop.tenant.id, leave.id, { status: 'approved' }, shop.user.id);
  assert.equal(approved.status, 'approved');

  // 2. Sales Target vs Actual Attainment from POSOrder
  await hrPayrollService.setSalesTarget(shop.tenant.id, shop.primaryBranch.id, {
    userId: shop.user.id,
    month,
    targetAmount: 200000,
    targetGoldGrams: 20
  });
  const cat = await prisma.category.create({ data: { tenantId: shop.tenant.id, name: 'Rings', slug: 'rings-hr' } });
  const ring = await prisma.product.create({
    data: { tenantId: shop.tenant.id, storeId: shop.primaryBranch.id, categoryId: cat.id, sku: 'RNG-HR1', name: 'Ring', price: 100000, finalPrice: 100000, stock: 2, status: 'active' }
  });
  await posOrderService.createOrder({
    tenantId: shop.tenant.id,
    storeId: shop.primaryBranch.id,
    shop_id: shop.primaryBranch.shop_id,
    customerId: shop.user.id,
    billedBy: shop.user.id,
    payments: [{ method: 'cash', amount: 100000 }],
    subTotal: 100000,
    totalGST: 0,
    grandTotal: 100000,
    items: [{ productId: ring.id, quantity: 1, price: 100000, totalAmount: 100000 }]
  });
  const targets = await hrPayrollService.listSalesTargets(shop.tenant.id, month);
  assert.equal(targets[0].achievedAmount, 100000);
  assert.equal(targets[0].attainmentPercent, 50);

  // 3. Monthly Payroll Run posts balanced 5100_SALARY_EXPENSE / 1002_BANK GL
  const payroll = await hrPayrollService.processPayrollRun(shop.tenant.id, shop.primaryBranch.id, {
    userId: shop.user.id,
    month,
    baseSalary: 35000,
    bonus: 5000,
    deductions: 1000,
    paymentMethod: 'bank'
  }, shop.user.id);
  assert.equal(Number(payroll.netPay), 39000);

  const tb = await accountingService.getTrialBalance(shop.tenant.id);
  assert.equal(tb.isBalanced, true);
  assert.ok(tb.accounts.some((a) => a.accountCode === '5100_SALARY_EXPENSE' && a.debit === 39000));

  // 4. Platform Backup Snapshot Create + Verify/Restore Dry Run
  const snap = await platformService.createBackupSnapshot(pUser.id, { scope: 'full_platform' });
  const verified = await platformService.verifyAndRestoreBackup(pUser.id, snap.id, { dryRun: true });
  assert.equal(verified.integrityVerified, true);
  assert.equal(verified.restoredSummary.tenants, 1);
});

test('PR25: TDS/TCS statutory deductions + 206AA fallback + Challan remittance, Petty Cash & Inventory-to-GL Reconciliation', async () => {
  harness.resetAll();
  const plan = await prisma.subscriptionPlan.create({
    data: { code: 'growth', name: 'Growth', monthlyPrice: 2499, maxBranches: 3, maxUsers: 25, isActive: true, features: ['accounting', 'procurement'] }
  });
  const shop = await tenantService.registerShopTenant({
    businessName: 'Statutory Jewels',
    ownerName: 'Ramesh',
    ownerEmail: 'ramesh@statutory.com',
    ownerPhone: '9899990011',
    password: 'Password@123',
    planCode: plan.code
  });

  // 1. TDS 194C with valid PAN -> 1% = Rs 500
  const tdsWithPan = await taxComplianceService.recordTaxWithholding(shop.tenant.id, shop.primaryBranch.id, {
    taxType: 'TDS_194C',
    partyType: 'KARIGAR',
    partyName: 'Suresh Casting',
    partyPan: 'ABCDE1234F',
    grossAmount: 50000
  }, shop.user.id);
  assert.equal(Number(tdsWithPan.ratePercent), 1);
  assert.equal(Number(tdsWithPan.taxAmount), 500);
  assert.equal(Number(tdsWithPan.netPayable), 49500);

  // 2. TDS without PAN enforces Sec 206AA 20% higher rate -> Rs 2000
  const tdsNoPan = await taxComplianceService.recordTaxWithholding(shop.tenant.id, shop.primaryBranch.id, {
    taxType: 'TDS_194J',
    partyType: 'VENDOR',
    partyName: 'Consultant X',
    grossAmount: 10000
  }, shop.user.id);
  assert.equal(Number(tdsNoPan.ratePercent), 20);
  assert.equal(Number(tdsNoPan.taxAmount), 2000);

  // 3. Remit Challan settles 2210_TDS_PAYABLE
  const remitted = await taxComplianceService.remitTaxChallan(shop.tenant.id, tdsWithPan.id, {
    challanNumber: 'BSR-02910-01',
    paymentMethod: 'bank'
  }, shop.user.id);
  assert.equal(remitted.status, 'remitted');

  // 4. Petty Cash replenish & spend keeps 1005_PETTY_CASH accurate
  await taxComplianceService.recordPettyCash(shop.tenant.id, shop.primaryBranch.id, { mode: 'replenish', amount: 5000 }, shop.user.id);
  const pcAfter = await taxComplianceService.recordPettyCash(shop.tenant.id, shop.primaryBranch.id, { mode: 'spend', amount: 800, category: 'refreshments' }, shop.user.id);
  assert.equal(pcAfter.pettyCashBalance, 4200);

  // 5. Inventory-to-GL recon check returns structured audit
  const invGl = await taxComplianceService.verifyInventoryToGlReconciliation(shop.tenant.id, shop.primaryBranch.id);
  assert.equal(invGl.status, 'RECONCILED');

  const tb = await accountingService.getTrialBalance(shop.tenant.id);
  assert.equal(tb.isBalanced, true);
});

test('PR26: Gold Metal Loan (GML) Drawdown -> RawMetalStock & 2310_GOLD_METAL_LOAN GL -> Metal+Cash+Interest Repayment', async () => {
  harness.resetAll();
  const plan = await prisma.subscriptionPlan.create({
    data: { code: 'growth', name: 'Growth', monthlyPrice: 2499, maxBranches: 3, maxUsers: 25, isActive: true, features: ['procurement', 'accounting'] }
  });
  const shop = await tenantService.registerShopTenant({
    businessName: 'Bullion Credit Jewels',
    ownerName: 'Siddharth',
    ownerEmail: 'siddharth@bullioncredit.com',
    ownerPhone: '9899990012',
    password: 'Password@123',
    planCode: plan.code
  });

  const loan = await wholesaleContractsService.createGoldMetalLoan(shop.tenant.id, shop.primaryBranch.id, {
    lenderName: 'SBI Bullion GML Desk',
    metalType: 'Gold',
    purity: '24K',
    borrowedGrams: 100,
    drawdownRatePerGram: 7500,
    interestRatePct: 4.5
  }, shop.user.id);
  assert.match(loan.loanNumber, /^GML-/);
  assert.equal(Number(loan.principalValueInr), 750000);

  // Partial metal repayment (40g) + cash principal (450,000 for remaining 60g) + interest (5,000) -> closes GML cleanly
  await wholesaleContractsService.repayGoldMetalLoan(shop.tenant.id, loan.id, {
    repayGrams: 40,
    cashPrincipalInr: 450000,
    interestPaidInr: 5000,
    paymentMethod: 'bank'
  }, shop.user.id);

  const loansAfter = await wholesaleContractsService.listGoldMetalLoans(shop.tenant.id, shop.primaryBranch.id);
  assert.equal(loansAfter[0].status, 'closed');

  const tb = await accountingService.getTrialBalance(shop.tenant.id);
  assert.equal(tb.isBalanced, true);
  assert.ok(tb.accounts.some((a) => a.accountCode === '5300_INTEREST_EXPENSE' && a.debit === 5000));
  const gmlAcct = tb.accounts.find((a) => a.accountCode === '2310_GOLD_METAL_LOAN');
  assert.equal(gmlAcct.credit, gmlAcct.debit);
});

test('PR27: BI Insights detects aged Dead-Stock, Category Reorder Forecast & High-Discount / Below-Cost Anomalies', async () => {
  harness.resetAll();
  const plan = await prisma.subscriptionPlan.create({
    data: { code: 'growth', name: 'Growth', monthlyPrice: 2499, maxBranches: 3, maxUsers: 25, isActive: true, features: ['pos', 'reports'] }
  });
  const shop = await tenantService.registerShopTenant({
    businessName: 'Insight Jewels BI',
    ownerName: 'Ananya',
    ownerEmail: 'ananya@bi.com',
    ownerPhone: '9899990013',
    password: 'Password@123',
    planCode: plan.code
  });
  const cat = await prisma.category.create({ data: { tenantId: shop.tenant.id, name: 'Bracelets', slug: 'bracelets-bi' } });

  // Old 120-day aged dead stock item
  const oldDate = new Date(Date.now() - 120 * 86400000);
  const deadItem = await prisma.product.create({
    data: { tenantId: shop.tenant.id, shopId: shop.primaryBranch.shop_id, categoryId: cat.id, sku: 'OLD-120', tagId: 'TAG-OLD-120', description: 'Heavy Gold Kada', name: 'Heavy Kada', price: 90000, finalPrice: 90000, stock: 1, status: 'active', createdAt: oldDate }
  });
  assert.ok(deadItem.id);

  // Fast-moving item sold below cost & high discount -> triggers Anomaly + Reorder suggestion
  const fastItem = await prisma.product.create({
    data: { tenantId: shop.tenant.id, shopId: shop.primaryBranch.shop_id, categoryId: cat.id, sku: 'FST-01', tagId: 'TAG-FST-01', description: 'Diamond Tennis Bracelet', name: 'Tennis Bracelet', price: 50000, purchasePrice: 48000, finalPrice: 50000, stock: 5, status: 'active' }
  });
  await posOrderService.createOrder({
    tenantId: shop.tenant.id,
    storeId: shop.primaryBranch.id,
    shop_id: shop.primaryBranch.shop_id,
    customerId: shop.user.id,
    billedBy: shop.user.id,
    payments: [{ method: 'cash', amount: 180000 }],
    subTotal: 250000,
    discount: 70000, // 28% discount > 15% threshold + below cost (180k < 240k cost)!
    totalGST: 0,
    grandTotal: 180000,
    items: [{ productId: fastItem.id, quantity: 5, price: 50000, totalAmount: 180000 }]
  });

  const bi = await reportsService.getBusinessIntelligenceInsights(shop.tenant.id, shop.primaryBranch.id);
  assert.equal(bi.deadStockCount, 1);
  assert.equal(bi.deadStockValueInr, 90000);
  assert.ok(bi.reorderSuggestions.some((r) => r.category === 'Bracelets' && r.recommendedOrderQty > 0));
  assert.ok(bi.anomalyCount >= 2);
  assert.ok(bi.anomalies.some((a) => a.type === 'HIGH_DISCOUNT'));
  assert.ok(bi.anomalies.some((a) => a.type === 'NEGATIVE_MARGIN'));
});

test('PR28: Silver Sale + Gold+Diamond Mixed Qty=2 Cart Scaling & Cheque Billing 1002_BANK', async () => {
  harness.resetAll();
  const plan = await prisma.subscriptionPlan.create({
    data: { code: 'growth', name: 'Growth', monthlyPrice: 2499, maxBranches: 3, maxUsers: 25, isActive: true, features: ['pos', 'accounting'] }
  });
  const shop = await tenantService.registerShopTenant({
    businessName: 'Mixed Silver Gold Jewels',
    ownerName: 'Kavita',
    ownerEmail: 'kavita@mixed.com',
    ownerPhone: '9899990020',
    password: 'Password@123',
    planCode: plan.code
  });
  await prisma.goldRate.createMany({
    data: [
      { tenantId: shop.tenant.id, metal: 'gold', purity: '22K', ratePerGram: 7000, effectiveDate: new Date() },
      { tenantId: shop.tenant.id, metal: 'silver', purity: '925', ratePerGram: 95, effectiveDate: new Date() }
    ]
  });
  await prisma.diamondRate.create({
    data: { tenantId: shop.tenant.id, cut: 'Excellent', color: 'D', clarity: 'VVS1', ratePerCarat: 60000, effectiveDate: new Date() }
  });
  const cat = await prisma.category.create({ data: { tenantId: shop.tenant.id, name: 'Rings', slug: 'rings-mixed' } });

  const mixedRing = await prisma.product.create({
    data: {
      tenantId: shop.tenant.id,
      shopId: shop.primaryBranch.shop_id,
      categoryId: cat.id,
      sku: 'MIX-22K-DIA',
      tagId: 'TAG-MIX-1',
      description: '22K Gold + 0.5ct Diamond Ring',
      name: 'Solitaire Gold Ring',
      price: 75000,
      purchasePrice: 60000,
      finalPrice: 77250,
      makingCharges: 5000,
      makingChargeType: 'fixed',
      gstRate: 3,
      stock: 5,
      status: 'active',
      metalDetails: { metalType: 'Gold', purity: '22K', grossWeight: 5.1, netWeight: 5.0 },
      stoneDetails: [{ stoneType: 'diamond', carat: '0.5', cut: 'Excellent', color: 'D', clarity: 'VVS1' }]
    }
  });
  const silverPayal = await prisma.product.create({
    data: {
      tenantId: shop.tenant.id,
      shopId: shop.primaryBranch.shop_id,
      categoryId: cat.id,
      sku: 'SLV-925-01',
      tagId: 'TAG-SLV-1',
      description: '925 Silver Anklet Pair',
      name: 'Silver Payal',
      price: 4750,
      purchasePrice: 3500,
      finalPrice: 4892.5,
      makingCharges: 500,
      makingChargeType: 'fixed',
      gstRate: 3,
      stock: 4,
      status: 'active',
      metalDetails: { metalType: 'Silver', purity: '925', grossWeight: 45, netWeight: 45 }
    }
  });

  // 1. Verify calculateCartPrice scales qty=2 across metal (2*5g*7000=70000), fixed making (2*5000=10000), stone (2*0.5*60000=60000) -> 140000 subTotal!
  const cartCalc = await posOrderService.calculateCartPrice(
    [{ product: mixedRing.id, quantity: 2 }],
    shop.primaryBranch.id,
    null,
    null,
    null,
    shop.tenant.id
  );
  assert.equal(cartCalc.items[0].calculatedPrice.metalValue, 70000);
  assert.equal(cartCalc.items[0].calculatedPrice.makingCharge, 10000);
  assert.equal(cartCalc.items[0].calculatedPrice.stoneValue, 60000);
  assert.equal(cartCalc.summary.subtotal, 140000);
  assert.equal(cartCalc.summary.grossSubtotal, 140000);
  assert.equal(cartCalc.summary.gst, 4200);
  assert.equal(cartCalc.summary.total, 144200);

  // 2. Cheque POS billing for Mixed Ring (qty=2) + Silver Payal -> posts balanced 1002_BANK & 5200_COGS
  const grandTotal = 149092.5;
  const order = await posOrderService.createOrder({
    tenantId: shop.tenant.id,
    storeId: shop.primaryBranch.id,
    shop_id: shop.primaryBranch.shop_id,
    customerId: shop.user.id,
    billedBy: shop.user.id,
    payments: [{ method: 'cheque', chequeNumber: 'CHQ-900112', amount: grandTotal }],
    subTotal: 144750,
    totalGST: 4342.5,
    grandTotal,
    items: [
      { productId: mixedRing.id, quantity: 2, price: 70000, totalAmount: 144200 },
      { productId: silverPayal.id, quantity: 1, price: 4750, totalAmount: 4892.5 }
    ]
  });
  assert.ok(order.id);
  const tb = await accountingService.getTrialBalance(shop.tenant.id);
  assert.equal(tb.isBalanced, true);
  const bankAcct = tb.accounts.find((a) => a.accountCode === '1002_BANK');
  assert.equal(bankAcct.debit, grandTotal);
});

test('PR29: Multi-Purity Credit Memo Redemption (22K -> 18K) + Partial Return QC Melt -> RawMetalStock & Delete Reversal', async () => {
  harness.resetAll();
  const plan = await prisma.subscriptionPlan.create({
    data: { code: 'growth', name: 'Growth', monthlyPrice: 2499, maxBranches: 3, maxUsers: 25, isActive: true, features: ['pos', 'accounting'] }
  });
  const shop = await tenantService.registerShopTenant({
    businessName: 'Purity Exchange Jewels',
    ownerName: 'Mahesh',
    ownerEmail: 'mahesh@purity.com',
    ownerPhone: '9899990021',
    password: 'Password@123',
    planCode: plan.code
  });
  await prisma.goldRate.createMany({
    data: [
      { tenantId: shop.tenant.id, metal: 'gold', purity: '22K', ratePerGram: 7000, effectiveDate: new Date() },
      { tenantId: shop.tenant.id, metal: 'gold', purity: '18K', ratePerGram: 5727, effectiveDate: new Date() }
    ]
  });
  const cat = await prisma.category.create({ data: { tenantId: shop.tenant.id, name: 'Chains', slug: 'chains-pur' } });
  const item1 = await prisma.product.create({
    data: {
      tenantId: shop.tenant.id,
      shopId: shop.primaryBranch.shop_id,
      categoryId: cat.id,
      sku: 'CHN-22K',
      tagId: 'TAG-CHN-1',
      description: '22K Gold Chain',
      name: 'Rope Chain',
      price: 70000,
      purchasePrice: 62000,
      finalPrice: 72100,
      gstRate: 3,
      stock: 2,
      status: 'active',
      metalDetails: { metalType: 'Gold', purity: '22K', grossWeight: 10, netWeight: 10 }
    }
  });
  const item2 = await prisma.product.create({
    data: {
      tenantId: shop.tenant.id,
      shopId: shop.primaryBranch.shop_id,
      categoryId: cat.id,
      sku: 'CHN-18K',
      tagId: 'TAG-CHN-2',
      description: '18K Gold Chain',
      name: 'Box Chain',
      price: 57270,
      purchasePrice: 50000,
      finalPrice: 58988.1,
      gstRate: 3,
      stock: 2,
      status: 'active',
      metalDetails: { metalType: 'Gold', purity: '18K', grossWeight: 10, netWeight: 10 }
    }
  });

  // Create Cash Advance Credit Memo via controller -> verify GL entry posted & reversed on delete
  let advRes = null;
  await new Promise((resolve, reject) => {
    const req = {
      tenantId: shop.tenant.id,
      branchId: shop.primaryBranch.id,
      shopCode: shop.primaryBranch.shop_id,
      user: { id: shop.user.id, name: 'Owner' },
      body: { customer: shop.user.id, originalAmount: 25000, paymentMethod: 'cash', referencePurity: '22K', lockedGoldRate: 7000 }
    };
    const res = { status() { return this; }, json(b) { advRes = b; resolve(); return this; } };
    creditMemoController.createCreditMemo(req, res, reject);
  });
  assert.equal(advRes.success, true);

  // Create a second unused Cash Memo & delete it -> must reverse GL cleanly
  let delMemoRes = null;
  await new Promise((resolve, reject) => {
    const req = {
      tenantId: shop.tenant.id,
      branchId: shop.primaryBranch.id,
      shopCode: shop.primaryBranch.shop_id,
      user: { id: shop.user.id, name: 'Owner' },
      body: { customer: shop.user.id, originalAmount: 5000, paymentMethod: 'upi', referencePurity: '18K', lockedGoldRate: 5727 }
    };
    const res = { status() { return this; }, json(b) { delMemoRes = b; resolve(); return this; } };
    creditMemoController.createCreditMemo(req, res, reject);
  });
  await new Promise((resolve, reject) => {
    const req = { tenantId: shop.tenant.id, params: { id: delMemoRes.data.id }, user: { id: shop.user.id } };
    const res = { status() { return this; }, json() { resolve(); return this; } };
    creditMemoController.deleteCreditMemo(req, res, reject);
  });

  // Multi-purity calculation with applied credit memo (via validated token flow in createOrder)
  const calc = await posOrderService.calculateCartPrice(
    [{ product: item1.id, quantity: 1 }, { product: item2.id, quantity: 1 }],
    shop.primaryBranch.id,
    null,
    [advRes.data.memoId],
    null,
    shop.tenant.id
  );
  assert.ok(calc.summary.goldLock.consumedRefGrams > 0);

  // Authorize credit memo redemption via single-use redemptionAuthToken (just like POS verifyCombinedRedemptionOtp)
  await cacheHelper.set('credit_memo_auth_token_pr29', { used: false, memoIds: [advRes.data.memoId] }, 300);

  // Order paying ₹25,000 Credit Memo + balance Cash
  const subTotal = 127270;
  const totalGST = 3818.1;
  const grandTotal = 131088.1;
  const order = await posOrderService.createOrder({
    tenantId: shop.tenant.id,
    storeId: shop.primaryBranch.id,
    shop_id: shop.primaryBranch.shop_id,
    customerId: shop.user.id,
    billedBy: shop.user.id,
    payments: [
      { method: 'credit_memo', memoId: advRes.data.memoId, referenceId: advRes.data.memoId, amount: 25000, redemptionAuthToken: 'token_pr29' },
      { method: 'cash', amount: Number((grandTotal - 25000).toFixed(2)) }
    ],
    subTotal,
    totalGST,
    grandTotal,
    items: [
      { productId: item1.id, quantity: 1, price: 70000, taxAmount: 2100, totalAmount: 72100 },
      { productId: item2.id, quantity: 1, price: 57270, taxAmount: 1718.1, totalAmount: 58988.1 }
    ]
  });

  // Partial return of item2 (18K chain) + QC transition to 'melted' -> RawMetalStock incremented
  const ret = await posOrderService.processReturn(order.id, {
    refundMethod: 'cash',
    items: [{ productId: item2.id, quantity: 1, reason: 'Exchange melt' }]
  }, shop.user.id, shop.tenant.id);
  const qc = await posOrderService.releaseReturnQC(ret.returnRecord.id, { outcome: 'melted', qcNotes: 'Sent to melting pot' }, shop.user.id, shop.tenant.id);
  assert.equal(qc.qcStatus, 'melted');
  const raw18 = await prisma.rawMetalStock.findFirst({ where: { tenantId: shop.tenant.id, storeId: shop.primaryBranch.id, purity: '18K' } });
  assert.ok(raw18 && Number(raw18.balanceGrams) >= 10);

  const tb = await accountingService.getTrialBalance(shop.tenant.id);
  assert.equal(tb.isBalanced, true);
});

test('PR30: End-to-End Matured Scheme POS Redemption + Customer Udhar Receipt GL & Cashbook', async () => {
  harness.resetAll();
  const plan = await prisma.subscriptionPlan.create({
    data: { code: 'growth', name: 'Growth', monthlyPrice: 2499, maxBranches: 3, maxUsers: 25, isActive: true, features: ['pos', 'schemes', 'accounting'] }
  });
  const shop = await tenantService.registerShopTenant({
    businessName: 'Scheme & Udhar Jewels',
    ownerName: 'Suresh',
    ownerEmail: 'suresh@schemeudhar.com',
    ownerPhone: '9899990022',
    password: 'Password@123',
    planCode: plan.code
  });
  await prisma.user.update({ where: { id: shop.user.id }, data: { panNumber: 'ABCDE1234F', aadharNumber: '123456789012', address: 'Mumbai' } });
  await prisma.goldRate.create({ data: { tenantId: shop.tenant.id, metal: 'gold', purity: '22K', ratePerGram: 7000, effectiveDate: new Date() } });
  const cat = await prisma.category.create({ data: { tenantId: shop.tenant.id, name: 'Bangles', slug: 'bangles-sch' } });
  const prod = await prisma.product.create({
    data: {
      tenantId: shop.tenant.id,
      shopId: shop.primaryBranch.shop_id,
      categoryId: cat.id,
      sku: 'BGL-SCH-01',
      tagId: 'TAG-BGL-1',
      description: '22K Bridal Bangle',
      name: 'Bridal Bangle',
      price: 100000,
      purchasePrice: 80000,
      finalPrice: 103000,
      stock: 2,
      status: 'active',
      metalDetails: { metalType: 'Gold', purity: '22K', grossWeight: 12, netWeight: 12 }
    }
  });

  // Enroll matured 11-month scheme with pre-paid 50,000 INR & KYC + Customer+Mgmt OTP flags
  const scheme = await prisma.scheme.create({
    data: {
      tenantId: shop.tenant.id,
      storeId: shop.primaryBranch.id,
      shopId: shop.primaryBranch.shop_id,
      customerId: shop.user.id,
      schemeNumber: 'SCH-MAT-001',
      schemeType: 'GOLD',
      monthlyAmount: 5000,
      durationMonths: 11,
      totalPaid: 55000,
      accumulatedGrams: 8.0,
      purity: '22K',
      startDate: new Date(Date.now() - 340 * 86400000),
      maturityDate: new Date(Date.now() - 5 * 86400000),
      status: 'matured',
      customerOtpVerified: true,
      managementOtpVerified: true
    }
  });

  // Set pre-verified OTP flags (matching POS UI 2-step scheme verification flow)
  await cacheHelper.set(`scheme_customer_verified_${scheme.id}`, true, 300);
  await cacheHelper.set(`scheme_mgmt_verified_${scheme.id}`, true, 300);

  // POS Checkout paying ₹55,000 via scheme_redemption + ₹48,000 via Udhar (credit)
  const order = await posOrderService.createOrder({
    tenantId: shop.tenant.id,
    storeId: shop.primaryBranch.id,
    shop_id: shop.primaryBranch.shop_id,
    customerId: shop.user.id,
    customerPan: 'ABCDE1234F',
    billedBy: shop.user.id,
    payments: [
      { method: 'scheme_redemption', schemeId: scheme.id, referenceId: scheme.id, amount: 55000 },
      { method: 'credit', amount: 48000 }
    ],
    subTotal: 100000,
    totalGST: 3000,
    grandTotal: 103000,
    items: [{ productId: prod.id, quantity: 1, price: 100000, taxAmount: 3000, totalAmount: 103000 }]
  });
  assert.ok(order.id);
  const schemeAfter = await prisma.scheme.findFirst({ where: { id: scheme.id } });
  assert.equal(schemeAfter.status, 'redeemed');

  // Settle ₹48,000 Customer Udhar via accountingController.recordPayment -> posts Cashbook + 1002_BANK Dr / 1200_AR Cr
  await new Promise((resolve, reject) => {
    const req = {
      tenantId: shop.tenant.id,
      branchId: shop.primaryBranch.id,
      user: { id: shop.user.id },
      body: { customerId: shop.user.id, amount: 48000, paymentMethod: 'upi', notes: 'Udhar cleared via UPI' }
    };
    const res = { status() { return this; }, json() { resolve(); return this; } };
    accountingController.recordPayment(req, res, reject);
  });

  const tb = await accountingService.getTrialBalance(shop.tenant.id);
  assert.equal(tb.isBalanced, true);
  const arAcct = tb.accounts.find((a) => a.accountCode === '1200_AR');
  assert.equal(arAcct.debit, 48000);
  assert.equal(arAcct.credit, 48000);
});

test('PR31: Manufacturing Excess Wastage Manager Approval + Scrap Return + Inv-to-GL Reconciled', async () => {
  harness.resetAll();
  const plan = await prisma.subscriptionPlan.create({
    data: { code: 'growth', name: 'Growth', monthlyPrice: 2499, maxBranches: 3, maxUsers: 25, isActive: true, features: ['manufacturing', 'accounting'] }
  });
  const shop = await tenantService.registerShopTenant({
    businessName: 'Approved Wastage Forge',
    ownerName: 'Harish',
    ownerEmail: 'harish@forge.com',
    ownerPhone: '9899990023',
    password: 'Password@123',
    planCode: plan.code
  });
  const cat = await prisma.category.create({ data: { tenantId: shop.tenant.id, name: 'Necklaces', slug: 'necklaces-wastage' } });
  await prisma.rawMetalStock.create({
    data: { tenantId: shop.tenant.id, storeId: shop.primaryBranch.id, metalType: 'Gold', purity: '22K', balanceGrams: 40, avgCostPerGram: 6000 }
  });
  const karigar = await manufacturingService.createKarigar(shop.tenant.id, { name: 'Shankar Artisans', phone: '9876500111', labourRatePerGram: 400 });
  const mfo = await manufacturingService.createJobCard(shop.tenant.id, shop.primaryBranch.id, {
    karigarId: karigar.id,
    designName: 'Antique Haram',
    categoryId: cat.id,
    targetPurity: '22K',
    expectedGrossWeight: 20,
    expectedWastagePct: 3
  }, shop.user.id);

  await manufacturingService.issueMaterials(shop.tenant.id, mfo.id, { metalGrams: 20, metalPurity: '22K' }, shop.user.id);
  // Manager approves excess wastage (4g wastage = 20% > 3% limit) + returns 1g scrap to pool
  const completed = await manufacturingService.receiveFinishedGoods(shop.tenant.id, mfo.id, {
    receivedNetGrams: 15,
    scrapReturnedGrams: 1,
    sku: 'HAR-APPROVED-01',
    huid: 'HUID99',
    approveExcessWastage: true,
    sellingPrice: 140000
  }, shop.user.id);
  assert.equal(completed.excessWastageApproved, true);
  assert.equal(Number(completed.actualWastageGrams), 4);

  const rawPool = await prisma.rawMetalStock.findFirst({ where: { tenantId: shop.tenant.id, storeId: shop.primaryBranch.id, purity: '22K' } });
  assert.equal(Number(rawPool.balanceGrams), 21); // 40 - 20 issued + 1 scrap returned

  const tb = await accountingService.getTrialBalance(shop.tenant.id);
  assert.equal(tb.isBalanced, true);
});

test('PR32: Duplicate Razorpay Order Webhook Idempotency + Mobile 409 OTP Selection + Revoked Access Token Rejection', async () => {
  harness.resetAll();
  const plan = await prisma.subscriptionPlan.create({
    data: { code: 'growth', name: 'Growth', monthlyPrice: 2499, maxBranches: 3, maxUsers: 25, isActive: true, features: ['pos', 'orders'] }
  });
  const shopA = await tenantService.registerShopTenant({
    businessName: 'Webhook Jewels A',
    ownerName: 'Nitin',
    ownerEmail: 'nitin@wha.com',
    ownerPhone: '9899990024',
    password: 'Password@123',
    planCode: plan.code
  });
  const shopB = await tenantService.registerShopTenant({
    businessName: 'Webhook Jewels B',
    ownerName: 'Nitin B',
    ownerEmail: 'nitin@whb.com',
    ownerPhone: '9899990025',
    password: 'Password@123',
    planCode: plan.code
  });
  // Add same phone to Shop B to test OTP 409 shop disambiguation
  await prisma.user.create({
    data: { tenantId: shopB.tenant.id, homeBranchId: shopB.primaryBranch.id, name: 'Nitin B2', phone: '9899990024', isActive: true, role: 'user' }
  });
  const origSandbox = process.env.IS_SANDBOX;
  const origMaster = process.env.ALLOW_MASTER_TEST_OTP;
  process.env.IS_SANDBOX = 'true';
  process.env.ALLOW_MASTER_TEST_OTP = 'true';
  await authService.sendOTP('9899990024');
  await assert.rejects(
    () => authService.verifyOTP('9899990024', '123456'),
    (err) => err.statusCode === 409 && err.data?.requiresShopSelection === true && Array.isArray(err.data?.tenants) && err.data.tenants.length === 2
  );
  // Explicit tenantId succeeds on retry with the SAME OTP without needing to resend!
  const otpLogin = await authService.verifyOTP('9899990024', '123456', null, null, shopA.tenant.id);
  assert.ok(otpLogin.tokens.accessToken);
  process.env.IS_SANDBOX = origSandbox;
  process.env.ALLOW_MASTER_TEST_OTP = origMaster;

  // Revoking session must immediately reject existing accessToken in authenticate middleware
  const sessions = await authService.listActiveSessions(shopA.user.id);
  assert.ok(sessions.length >= 1);
  await authService.revokeSession(shopA.user.id, sessions[0].id);
  let mwErr = null;
  await authenticate({ headers: { authorization: `Bearer ${otpLogin.tokens.accessToken}` } }, {}, (e) => { mwErr = e; });
  assert.ok(mwErr && mwErr.statusCode === 401);

  // Duplicate Razorpay payment.captured webhook on existing Order is idempotent
  const origWhSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
  process.env.RAZORPAY_WEBHOOK_SECRET = 'wh_dup_secret_test';
  const order = await prisma.order.create({
    data: {
      tenantId: shopA.tenant.id,
      userId: shopA.user.id,
      orderNumber: 'ORD-WH-1',
      razorpayOrderId: 'order_rzp_dup_1',
      subTotal: 50000,
      taxTotal: 1500,
      grandTotal: 51500,
      paymentMethod: 'razorpay',
      paymentStatus: 'pending',
      orderStatus: 'pending'
    }
  });
  const payload = {
    event: 'payment.captured',
    payload: { payment: { entity: { id: 'pay_dup_1', order_id: 'order_rzp_dup_1' } } }
  };
  const rawBody = Buffer.from(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET).update(rawBody).digest('hex');
  await razorpayWebhook.handleWebhook({ headers: { 'x-razorpay-signature': sig }, body: payload, rawBody }, createMockRes());
  await razorpayWebhook.handleWebhook({ headers: { 'x-razorpay-signature': sig }, body: payload, rawBody }, createMockRes());
  const updatedOrder = await prisma.order.findFirst({ where: { id: order.id } });
  assert.equal(updatedOrder.paymentStatus, 'completed');
  process.env.RAZORPAY_WEBHOOK_SECRET = origWhSecret;
});

test('PR33: BIS AHC Dispatch StockMovement Fields & HUID Completeness', async () => {
  harness.resetAll();
  const plan = await prisma.subscriptionPlan.create({
    data: { code: 'growth', name: 'Growth', monthlyPrice: 2499, maxBranches: 3, maxUsers: 25, isActive: true, features: ['inventory', 'compliance'] }
  });
  const shop = await tenantService.registerShopTenant({
    businessName: 'AHC Verify Jewels',
    ownerName: 'Pooja',
    ownerEmail: 'pooja@ahc.com',
    ownerPhone: '9899990026',
    password: 'Password@123',
    planCode: plan.code
  });
  const cat = await prisma.category.create({ data: { tenantId: shop.tenant.id, name: 'Earrings', slug: 'earrings-ahc' } });
  const prod = await prisma.product.create({
    data: {
      tenantId: shop.tenant.id,
      shopId: shop.primaryBranch.shop_id,
      categoryId: cat.id,
      sku: 'EAR-AHC-1',
      tagId: 'TAG-EAR-1',
      description: 'Gold Studs',
      name: 'Gold Studs',
      price: 25000,
      finalPrice: 25750,
      stock: 1,
      status: 'active',
      categoryAttributes: { occasion: 'Daily' },
      metalDetails: { metalType: 'Gold', purity: '22K', grossWeight: 3.5, netWeight: 3.5 }
    }
  });
  const batch = await hallmarkingService.createHallmarkBatch(shop.tenant.id, shop.primaryBranch.id, {
    challanNumber: 'CH-BIS-201',
    ahcName: 'Rajkot Assaying',
    productIds: [prod.id]
  }, shop.user.id);
  const mv = await prisma.stockMovement.findFirst({ where: { tenantId: shop.tenant.id, productId: prod.id } });
  assert.ok(mv.transactionId && mv.movementType === 'adjustment');

  await hallmarkingService.completeHallmarkBatch(shop.tenant.id, batch.id, {
    items: [{ productId: prod.id, itemId: batch.items[0].id, huid: 'AB12CD', status: 'hallmarked' }]
  }, shop.user.id);
  const prodAfter = await prisma.product.findFirst({ where: { id: prod.id } });
  assert.equal(prodAfter.huid, 'AB12CD');
  assert.equal(prodAfter.categoryAttributes.occasion, 'Daily'); // existing attribute preserved
});

test('PR34: RFC6238 Base32 TOTP, Tender Mismatch & Period Lock Guards, Karigar TDS Subledger Sync, Non-POS GSTR & Cashbook Separation', async () => {
  harness.resetAll();
  const plan = await prisma.subscriptionPlan.create({
    data: { code: 'growth', name: 'Growth', monthlyPrice: 2499, maxBranches: 3, maxUsers: 25, isActive: true, features: ['pos', 'accounting', 'gst_reports'] }
  });
  const shop = await tenantService.registerShopTenant({
    businessName: 'Hardened ERP Jewels',
    ownerName: 'Siddharth',
    ownerEmail: 'siddharth@hardened.com',
    ownerPhone: '9899990027',
    password: 'Password@123',
    planCode: plan.code
  });

  // 1. Standard RFC 6238 Base32 2FA TOTP secret format + verification
  const twoFa = await authService.enable2FA(shop.user.id);
  assert.match(twoFa.secret, /^[A-Z2-7]{32}$/);
  assert.match(twoFa.otpauthUrl, /algorithm=SHA1/);
  const verified = await authService.verify2FA(shop.user.id, twoFa.currentVerificationCodeForTest);
  assert.equal(verified.verified, true);

  // 2. Karigar TDS 194C subledger sync + TDS decrements Karigar.labourBalance
  const karigar = await prisma.karigar.create({
    data: { tenantId: shop.tenant.id, name: 'Kishore Maker', phone: '9899990099', labourBalance: 10000 }
  });
  await taxComplianceService.recordTaxWithholding(shop.tenant.id, shop.primaryBranch.id, {
    taxType: 'TDS_194C',
    partyType: 'KARIGAR',
    partyId: karigar.id,
    partyName: 'Kishore Maker',
    partyPan: 'ABCDE1234F',
    grossAmount: 10000
  }, shop.user.id);
  const kAfterTds = await prisma.karigar.findFirst({ where: { id: karigar.id } });
  assert.equal(Number(kAfterTds.labourBalance), 9900); // 1% TDS = Rs 100 synced

  // 3. POS round-off within Rs 10 balances via 5030_ROUNDOFF, whereas mismatch > Rs 10 rejects!
  const cat = await prisma.category.create({ data: { tenantId: shop.tenant.id, name: 'Pendants', slug: 'pendants-h' } });
  const prod = await prisma.product.create({
    data: {
      tenantId: shop.tenant.id,
      shopId: shop.primaryBranch.shop_id,
      categoryId: cat.id,
      sku: 'H-RO-1',
      tagId: 'TAG-HRO-1',
      description: 'Gold Pendant',
      name: 'Gold Pendant',
      price: 20000,
      finalPrice: 20600,
      stock: 3,
      status: 'active'
    }
  });

  await assert.rejects(
    () => posOrderService.createOrder({
      tenantId: shop.tenant.id,
      storeId: shop.primaryBranch.id,
      shop_id: shop.primaryBranch.shop_id,
      customerId: shop.user.id,
      billedBy: shop.user.id,
      payments: [{ method: 'cash', amount: 15000 }], // short by Rs 5600 (> 10)!
      subTotal: 20000,
      totalGST: 600,
      grandTotal: 20600,
      items: [{ productId: prod.id, quantity: 1, price: 20000, taxAmount: 600, totalAmount: 20600 }]
    }),
    /does not match/i
  );

  // Valid round-off <= Rs 10 succeeds & Trial Balance remains balanced + Cashbook separates physical cash from UPI
  const ordOk = await posOrderService.createOrder({
    tenantId: shop.tenant.id,
    storeId: shop.primaryBranch.id,
    shop_id: shop.primaryBranch.shop_id,
    customerId: shop.user.id,
    billedBy: shop.user.id,
    payments: [
      { method: 'cash', amount: 10000 },
      { method: 'upi', amount: 10595 } // Rs 5 round-off
    ],
    subTotal: 20000,
    totalGST: 600,
    grandTotal: 20600,
    items: [{ productId: prod.id, quantity: 1, price: 20000, taxAmount: 600, totalAmount: 20600 }]
  });
  assert.ok(ordOk.id);

  // Completed GoldBarSale + Online Order are aggregated into GSTR-1 / GST Summary
  await prisma.goldBarSale.create({
    data: {
      tenantId: shop.tenant.id,
      storeId: shop.primaryBranch.id,
      orderNumber: 'GB-GST-1',
      staffId: shop.user.id,
      purity: '24K',
      quantity: 1,
      netWeight: 10,
      grossWeight: 10,
      metalRate: 7000,
      gstAmount: 2100,
      grandTotal: 72100,
      paymentMode: 'upi'
    }
  });
  const gstSum = await reportsService.getGSTSummary(shop.tenant.id, shop.primaryBranch.id);
  assert.equal(gstSum.totalGST, 2700); // 600 (POS) + 2100 (GoldBarSale)
  const gstr1 = await reportsService.getGSTR1Report(shop.tenant.id, shop.primaryBranch.id);
  assert.ok(gstr1.hsnSummary.some((h) => h.hsnCode === '7108'));

  const cb = await cashbookService.getCashbookByDate(shop.primaryBranch.id, new Date(), shop.tenant.id);
  assert.equal(cb.summary.physicalCashIn, 10000);
  assert.equal(cb.summary.nonCashCollections, 10595);

  const tb = await accountingService.getTrialBalance(shop.tenant.id);
  assert.equal(tb.isBalanced, true);
});
