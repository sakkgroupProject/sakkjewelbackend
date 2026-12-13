const { test } = require('node:test');
const assert = require('node:assert/strict');
const { installTestHarness } = require('./helpers/mockHarness');

const harness = installTestHarness();
const { prisma } = harness;

const tenantService = require('../modules/tenant/tenant.service');
const branchService = require('../modules/branch/branch.service');
const procurementExtrasService = require('../modules/vendor-purchase/procurement-extras.service');
const vendorLedgerService = require('../modules/accounting/vendor-ledger.service');
const inventoryService = require('../modules/product/inventory.service');
const counterMetalService = require('../modules/branch/counter-metal.service');
const posOrderService = require('../modules/pos-order/pos-order.service');
const accountingService = require('../modules/accounting/accounting.service');
const reportsService = require('../modules/reports/reports.service');
const crmService = require('../modules/user/crm.service');
const authService = require('../modules/auth/auth.service');
const platformService = require('../modules/platform/platform.service');
const purchaseOrderService = require('../modules/vendor-purchase/purchase-order.service');
const orderService = require('../modules/order/order.service');
const invoiceService = require('../modules/invoice/invoice.service');
const manufacturingService = require('../modules/manufacturing/manufacturing.service');
const loyaltyService = require('../modules/user/loyalty.service');
const creditMemoController = require('../modules/credit-memo/creditMemo.controller');

async function seedShop() {
  const plan = await prisma.subscriptionPlan.create({
    data: {
      code: 'enterprise',
      name: 'Enterprise Plan',
      monthlyPrice: 9999,
      maxBranches: 10,
      maxUsers: 50,
      isActive: true,
      features: ['pos', 'procurement', 'accounting', 'gst_compliance', 'manufacturing', 'stock_transfers']
    }
  });
  const shop = await tenantService.registerShopTenant({
    businessName: 'Heritage Crown Jewellers',
    ownerName: 'Vikram Seth',
    ownerPhone: '9820012345',
    ownerEmail: 'owner@heritagecrown.in',
    password: 'Password@123',
    gstin: '27HERIT1234F1Z5',
    state: 'Maharashtra',
    planCode: plan.code
  });
  await prisma.subscription.update({
    where: { id: shop.subscription.id },
    data: { status: 'active' }
  });
  const vendor = await prisma.vendor.create({
    data: { tenantId: shop.tenant.id, name: 'Zaveri Bullion & Diamonds', phone: '9988776655', gstNumber: '27ZAVRD1111K1Z1', outstandingBalance: 50000, advanceBalance: 0 }
  });
  const customer = await prisma.user.create({
    data: {
      tenantId: shop.tenant.id,
      name: 'Meera Kapoor',
      phone: '9811122233',
      email: 'meera@example.com',
      role: 'user',
      loyaltyPoints: 500,
      loyaltyTier: 'Gold',
      dateOfBirth: new Date(Date.now() + 10 * 86400000), // 10 days from now
      whatsappOptIn: true
    }
  });
  const product = await prisma.product.create({
    data: {
      tenantId: shop.tenant.id,
      storeId: shop.primaryBranch.id,
      name: '22K Kundan Choker',
      sku: 'SKU-KUNDAN-01',
      tagNumber: 'TAG-K01',
      barcode: '89011223344',
      price: 120000,
      purchasePrice: 95000,
      stock: 2,
      status: 'active',
      hsnCode: '7113',
      metalDetails: { create: { metalType: 'Gold', purity: '22K', grossWeight: 22.0, netWeight: 20.0 } }
    }
  });
  await prisma.inventoryBalance.create({
    data: { tenantId: shop.tenant.id, productId: product.id, storeId: shop.primaryBranch.id, quantity: 2, reservedQuantity: 0 }
  });
  return { shop, vendor, customer, product };
}

test('C1: Loose Stone Parcels, Raw Bullion Weighted Cost, Vendor Credit Note & Advance Settlement, Tags & Reservations', async () => {
  harness.resetAll();
  const { shop, vendor, customer, product } = await seedShop();

  // Loose stone parcel 4C + consume + over-consume block
  const parcel = await procurementExtrasService.createStoneParcel(
    shop.tenant.id,
    { lotNumber: 'LOT-DIA-2026', stoneType: 'Diamond', cut: 'Ideal', color: 'EF', clarity: 'VVS1', certification: 'GIA', totalCarats: 5.5, costPerCarat: 65000 },
    shop.user.id
  );
  const afterUse = await procurementExtrasService.consumeStoneParcel(shop.tenant.id, parcel.id, 1.5);
  assert.equal(Number(afterUse.remainingCarats), 4.0);
  await assert.rejects(
    () => procurementExtrasService.consumeStoneParcel(shop.tenant.id, parcel.id, 5.0),
    /Insufficient carats/i
  );

  // Raw metal intake twice -> weighted average cost check
  await procurementExtrasService.recordRawMetalPurchase(
    shop.tenant.id,
    shop.primaryBranch.id,
    { metalType: 'Gold', purity: '24K', weightGrams: 10, ratePerGram: 7000, vendorId: vendor.id },
    shop.user.id
  );
  const rm2 = await procurementExtrasService.recordRawMetalPurchase(
    shop.tenant.id,
    shop.primaryBranch.id,
    { metalType: 'Gold', purity: '24K', weightGrams: 10, ratePerGram: 8000, vendorId: vendor.id },
    shop.user.id
  );
  assert.equal(Number(rm2.balanceGrams), 20);
  assert.equal(Number(rm2.avgCostPerGram), 7500);

  // Vendor Credit Note reduces payable; Vendor Advance pay & settlement adjusts cleanly
  await procurementExtrasService.recordVendorCreditNote(
    shop.tenant.id,
    shop.primaryBranch.id,
    vendor.id,
    { amount: 10000, reason: 'Gold purity shortfall adjustment' },
    shop.user.id
  );
  await vendorLedgerService.recordVendorPayment({
    tenantId: shop.tenant.id,
    storeId: shop.primaryBranch.id,
    vendorId: vendor.id,
    amount: 25000,
    paymentMethod: 'neft',
    utrNumber: 'HDFCR998877',
    isAdvance: true,
    performedBy: shop.user.id
  });
  await procurementExtrasService.settleVendorAdvance(shop.tenant.id, shop.primaryBranch.id, vendor.id, 15000, shop.user.id);
  const updatedVendor = await prisma.vendor.findUnique({ where: { id: vendor.id } });
  assert.equal(Number(updatedVendor.advanceBalance), 10000);
  await assert.rejects(
    () => procurementExtrasService.settleVendorAdvance(shop.tenant.id, shop.primaryBranch.id, vendor.id, 20000, shop.user.id),
    /Insufficient vendor advance balance/i
  );

  // Product Tag Print & History + Stock Reservation & Release
  await inventoryService.printProductTag(product.id, { format: 'RFID', reason: 'INITIAL' }, shop.user.id, shop.tenant.id);
  await inventoryService.printProductTag(product.id, { format: 'BARCODE', reason: 'REPRINT_DAMAGED' }, shop.user.id, shop.tenant.id);
  const tagHistory = await inventoryService.getTagPrintHistory(product.id, shop.tenant.id);
  assert.equal(tagHistory.length, 2);

  await inventoryService.reserveProduct(product.id, { customerId: customer.id, quantity: 2 }, shop.user.id, shop.tenant.id, shop.primaryBranch.id);
  await assert.rejects(
    () => inventoryService.reserveProduct(product.id, { customerId: customer.id, quantity: 1 }, shop.user.id, shop.tenant.id, shop.primaryBranch.id),
    /unreserved unit/i
  );
  await inventoryService.releaseProductReservation(product.id, { quantity: 1 }, shop.user.id, shop.tenant.id, shop.primaryBranch.id);
  const bal = await prisma.inventoryBalance.findFirst({ where: { tenantId: shop.tenant.id, productId: product.id } });
  assert.equal(bal.reservedQuantity, 1);
});

test('C2: Showroom Counter Shifts, Salesperson Commissions & Customer 24K Metal Bank', async () => {
  harness.resetAll();
  const { shop, customer, product } = await seedShop();

  const counter = await counterMetalService.createCounter(shop.tenant.id, shop.primaryBranch.id, {
    code: 'CTR-01',
    name: 'Bridal Diamond Counter',
    assignedStaffId: shop.user.id
  });
  const session = await counterMetalService.openCounterSession(shop.tenant.id, shop.primaryBranch.id, counter.id, shop.user.id, 10000);

  // Complete a POS sale paying ₹1,23,600 (cash ₹50k + card ₹73.6k) + 100 loyalty points
  const order = await posOrderService.createOrder({
    tenantId: shop.tenant.id,
    storeId: shop.primaryBranch.id,
    customerId: customer.id,
    billedBy: shop.user.id,
    items: [{ product: product.id, quantity: 1, price: 120000, taxAmount: 3600, totalAmount: 123600 }],
    subTotal: 120000,
    totalGST: 3600,
    grandTotal: 123600,
    payments: [
      { method: 'cash', amount: 50000 },
      { method: 'card', amount: 72600 },
      { method: 'loyalty_points', amount: 1000, points: 100 }
    ]
  });
  assert.equal(order.loyaltyPointsRedeemed, 100);

  const closedSession = await counterMetalService.closeCounterSession(shop.tenant.id, session.id, { closingCash: 60000, notes: 'Shift end tallied' });
  assert.equal(Number(closedSession.expectedCash), 60000); // 10,000 opening + 50,000 cash sale
  assert.equal(closedSession.status, 'closed');

  const commissions = await reportsService.getSalespersonCommissions(shop.tenant.id, shop.primaryBranch.id, null, null, 2.0);
  assert.equal(commissions.staffCommissions.length, 1);
  assert.equal(commissions.staffCommissions[0].commissionAmount, 2472); // 2% of 123,600

  // Customer 24K Metal Bank deposit & withdrawal guard
  const dep = await counterMetalService.depositCustomerMetal(shop.tenant.id, { customerId: customer.id, purity: '22K', grossGrams: 10 }, shop.user.id);
  assert.equal(Number(dep.balancePureGrams), 9.1667);
  const wdr = await counterMetalService.withdrawCustomerMetal(shop.tenant.id, { customerId: customer.id, purity: '22K', grossGrams: 5 }, shop.user.id);
  assert.equal(Number(wdr.balancePureGrams), 4.5834);
  await assert.rejects(
    () => counterMetalService.withdrawCustomerMetal(shop.tenant.id, { customerId: customer.id, purity: '22K', grossGrams: 6 }, shop.user.id),
    /Insufficient fine gold balance/i
  );
});

test('C3: Bank Statement Reconciliation, Cash Flow, Multi-Branch Profitability & Fiscal Year Close Lock', async () => {
  harness.resetAll();
  const { shop, product } = await seedShop();

  // Add second branch for cost-centre P&L comparison
  const branch2 = await branchService.createBranch(shop.tenant.id, {
    name: 'Pune Boutique',
    address: 'FC Road, Deccan',
    city: 'Pune',
    state: 'Maharashtra',
    pincode: '411004',
    phone: '9820055555',
    invoicePrefix: 'PUN'
  }, shop.user.id);

  // Record Bank Sale in Branch 1 and Expense in Branch 2
  await accountingService.createJournalVoucher(
    shop.tenant.id,
    shop.primaryBranch.id,
    {
      voucherType: 'RECEIPT',
      narration: 'Bank NEFT jewellery receipt',
      lines: [
        { accountCode: '1002_BANK', debit: 80000, credit: 0 },
        { accountCode: '4001_SALES', debit: 0, credit: 80000 }
      ]
    },
    shop.user.id
  );
  await accountingService.createJournalVoucher(
    shop.tenant.id,
    branch2.id,
    {
      voucherType: 'PAYMENT',
      narration: 'Branch 2 showroom rent',
      lines: [
        { accountCode: '5002_EXPENSES', debit: 20000, credit: 0 },
        { accountCode: '1002_BANK', debit: 0, credit: 20000 }
      ]
    },
    shop.user.id
  );

  // Import Bank Statement & Reconcile against accounting entry
  const [stmtRow] = await accountingService.importBankStatements(shop.tenant.id, shop.primaryBranch.id, [
    { description: 'NEFT Deposit Customer', reference: 'UTR12345', credit: 80000 }
  ]);
  const bankDebitEntry = prisma.tables.accountingEntry.find((e) => e.tenantId === shop.tenant.id && e.accountCode === '1002_BANK' && Number(e.debit) === 80000);
  const matched = await accountingService.reconcileBankEntry(shop.tenant.id, stmtRow.id, bankDebitEntry.id);
  assert.equal(matched.isReconciled, true);
  assert.equal(matched.matchedEntryId, bankDebitEntry.id);

  // Cash Flow & Branch Cost-Centre Profitability
  const cf = await accountingService.getCashFlowStatement(shop.tenant.id);
  assert.equal(cf.operating.inflow, 80000);
  assert.equal(cf.operating.outflow, 20000);
  assert.equal(cf.netCashChange, 60000);

  const branchPnl = await accountingService.getBranchProfitability(shop.tenant.id);
  const b1 = branchPnl.find((b) => b.storeId === shop.primaryBranch.id);
  const b2 = branchPnl.find((b) => b.storeId === branch2.id);
  assert.equal(b1.netProfit, 80000);
  assert.equal(b2.netProfit, -20000);

  // Close Fiscal Year -> Locks period & carries net profit ₹60,000 into 3001_CAPITAL
  const fyStart = new Date(Date.now() - 86400000).toISOString();
  const fyEnd = new Date(Date.now() + 86400000).toISOString();
  const closedFy = await accountingService.closeFiscalYear(shop.tenant.id, { code: 'FY2026-27', startDate: fyStart, endDate: fyEnd }, shop.user.id);
  assert.equal(closedFy.closedNetProfit, 60000);
  assert.equal(closedFy.period.isLocked, true);

  // Posting inside locked FY must be rejected
  await assert.rejects(
    () =>
      accountingService.createJournalVoucher(
        shop.tenant.id,
        shop.primaryBranch.id,
        {
          voucherType: 'JOURNAL',
          lines: [
            { accountCode: '1001_CASH', debit: 100, credit: 0 },
            { accountCode: '3001_CAPITAL', debit: 0, credit: 100 }
          ]
        },
        shop.user.id
      ),
    /locked/i
  );
});

test('C4: CRM Occasions & Appointments, 2FA TOTP & Device Session Revocation, SaaS Support/Backups/Health', async () => {
  harness.resetAll();
  const { shop, customer } = await seedShop();

  // CRM Appointment, Complaint Resolution & 30d Birthday occasion
  const appt = await crmService.createAppointment(shop.tenant.id, shop.primaryBranch.id, {
    customerId: customer.id,
    purpose: 'Bridal Necklace Viewing',
    scheduledAt: new Date(Date.now() + 2 * 86400000).toISOString()
  });
  assert.equal(appt.status, 'scheduled');

  const cmp = await crmService.createComplaint(shop.tenant.id, {
    customerId: customer.id,
    subject: 'Polish luster dull',
    description: 'Requested complimentary steam clean'
  });
  const resolved = await crmService.resolveComplaint(shop.tenant.id, cmp.id, { status: 'resolved', resolutionNotes: 'Ultrasonic cleaned' });
  assert.equal(resolved.status, 'resolved');

  const analytics = await crmService.getCrmAnalyticsAndOccasions(shop.tenant.id, 30);
  assert.equal(analytics.upcomingOccasions.length, 1);
  assert.equal(analytics.upcomingOccasions[0].occasion, 'Birthday');
  assert.equal(analytics.upcomingOccasions[0].whatsappOptIn, true);

  // 2FA Enable + Login gate + Multi-device Session Revocation
  const twoFa = await authService.enable2FA(shop.user.id);
  assert.equal(twoFa.twoFactorEnabled, true);

  const challenge = await authService.login('owner@heritagecrown.in', 'Password@123', shop.tenant.code);
  assert.equal(challenge.requires2FA, true);

  await assert.rejects(
    () => authService.login('owner@heritagecrown.in', 'Password@123', shop.tenant.code, { totpCode: '000000' }),
    /Invalid two-factor/i
  );

  const authed = await authService.login('owner@heritagecrown.in', 'Password@123', shop.tenant.code, {
    totpCode: twoFa.currentVerificationCodeForTest,
    deviceInfo: 'Showroom iPad Pro'
  });
  assert.ok(authed.tokens.accessToken);
  const activeSessions = await authService.listActiveSessions(shop.user.id);
  assert.equal(activeSessions.length, 1);
  assert.equal(activeSessions[0].deviceInfo, 'Showroom iPad Pro');

  await authService.revokeAllSessions(shop.user.id);
  assert.equal((await authService.listActiveSessions(shop.user.id)).length, 0);

  // Tenant Support Ticket -> Platform Super Admin reply, Backup Snapshot & System Health
  const pAdmin = await prisma.platformUser.create({
    data: { name: 'SaaS Super Admin', email: 'super@sakkjewel.com', password: 'x', role: 'platform_super_admin' }
  });
  const ticket = await tenantService.createSupportTicket(shop.tenant.id, shop.user.id, {
    subject: 'GSTIN state update help',
    priority: 'high',
    message: 'Need to switch primary branch state code'
  });
  const replied = await platformService.replySupportTicket(pAdmin.id, ticket.id, {
    message: 'Updated branch settings unlocked for you.',
    status: 'resolved'
  });
  assert.equal(replied.status, 'resolved');
  assert.equal(replied.messages.length, 2);

  const backup = await platformService.createBackupSnapshot(pAdmin.id, { scope: 'full_platform' });
  assert.equal(backup.status, 'completed');
  const health = await platformService.getSystemHealthMetrics();
  assert.equal(health.status, 'healthy');
  assert.equal(health.totalTenants, 1);
  assert.ok(health.lastBackupAt);
});

test('C5: Old Gold Melting Loss % + RawMetalStock Intake, PO Quarantine QC Release, Online Order Return & e-Invoice JSON', async () => {
  harness.resetAll();
  const { shop, vendor, customer, product } = await seedShop();

  // 1. Old Gold Exchange with 5% Melting Loss (10g gross 22K -> 9.5g net melted @ ₹7000/g = ₹66,500) + Auto RawMetalStock credit
  let cmStatus = 0;
  let cmPayload = null;
  await new Promise((resolve, reject) => {
    const mockRes = {
      status(c) { cmStatus = c; return this; },
      json(p) { cmPayload = p; resolve(); return this; }
    };
    creditMemoController.createCreditMemo(
      {
        tenantId: shop.tenant.id,
        branchId: shop.primaryBranch.id,
        shopCode: shop.primaryBranch.shop_id,
        user: shop.user,
        body: {
          customer: customer.id,
          paymentMethod: 'gold_exchange',
          exchangePurity: '22K',
          exchangeWeight: 10,
          meltingLossPct: 5,
          lockedGoldRate: 7000
        }
      },
      mockRes,
      (err) => (err ? reject(err) : resolve())
    );
  });
  assert.equal(cmStatus, 201);
  assert.equal(Number(cmPayload.data.netMeltedGrams), 9.5);
  assert.equal(Number(cmPayload.data.originalAmount), 66500);

  const rawStock = await prisma.rawMetalStock.findFirst({
    where: { tenantId: shop.tenant.id, storeId: shop.primaryBranch.id, purity: '22K' }
  });
  assert.equal(Number(rawStock.balanceGrams), 9.5);
  assert.equal(Number(rawStock.avgCostPerGram), 7000);

  // 2. PO Quarantine QC Hold -> Activate to Sellable Stock
  const po = await purchaseOrderService.createPurchaseOrder(
    {
      tenantId: shop.tenant.id,
      storeId: shop.primaryBranch.id,
      vendorId: vendor.id,
      gstRate: 3,
      items: [{ product: product.id, quantity: 1, purchasePrice: 90000 }]
    },
    shop.user.id
  );
  const heldPo = await purchaseOrderService.receivePurchaseOrder(
    po.id,
    [{ productId: product.id, huid: 'HUIDQC901' }],
    shop.user.id,
    shop.tenant.id,
    { holdForQc: true, qcNotes: 'Pending finishing inspection' }
  );
  assert.equal(heldPo.qcStatus, 'hold');
  const heldSku = prisma.tables.product.find((p) => p.huid === 'HUIDQC901');
  assert.equal(heldSku.status, 'qc_pending');

  const qcPass = await purchaseOrderService.processPurchaseOrderQC(
    po.id,
    { qcStatus: 'passed', qcNotes: 'Hallmark verified' },
    shop.user.id,
    shop.tenant.id
  );
  assert.equal(qcPass.updatedPieces, 1);
  assert.equal(qcPass.purchaseOrder.qcStatus, 'passed');
  const activeSku = await prisma.product.findUnique({ where: { id: heldSku.id } });
  assert.equal(activeSku.status, 'active');

  // 3. E-Commerce Online Order Return + GSTN e-Invoice JSON v1.1 Payload
  const addr = await prisma.address.create({
    data: { userId: customer.id, name: 'Meera', phone: '9811122233', addressLine1: 'MG Road', city: 'Mumbai', state: 'Maharashtra', pincode: '400001' }
  });
  const onlineOrder = await prisma.order.create({
    data: {
      tenantId: shop.tenant.id,
      storeId: shop.primaryBranch.id,
      orderNumber: 'ORD-9001',
      userId: customer.id,
      subTotal: 120000,
      taxTotal: 3600,
      discountTotal: 0,
      grandTotal: 123600,
      paymentStatus: 'completed',
      paymentMethod: 'RAZORPAY',
      shippingAddressId: addr.id,
      orderStatus: 'delivered',
      items: { create: [{ productId: activeSku.id, quantity: 1, unitPrice: 120000, totalPrice: 123600 }] }
    }
  });
  const onlineRet = await orderService.returnOnlineOrder(
    onlineOrder.id,
    shop.user.id,
    { reason: 'Size mismatch', restockStatus: 'qc_pending' },
    shop.tenant.id
  );
  assert.equal(onlineRet.order.orderStatus, 'returned');
  assert.ok(onlineRet.creditNoteNumber.startsWith('ECN'));
  const returnedSku = await prisma.product.findUnique({ where: { id: activeSku.id } });
  assert.equal(returnedSku.status, 'qc_pending');

  // Generate GSTN e-Invoice JSON v1.1 payload
  const creditInv = await prisma.invoice.findFirst({ where: { tenantId: shop.tenant.id, invoiceNumber: onlineRet.creditNoteNumber } });
  const posOrderForInv = await posOrderService.createOrder({
    tenantId: shop.tenant.id,
    storeId: shop.primaryBranch.id,
    customerId: customer.id,
    billedBy: shop.user.id,
    items: [{ product: product.id, quantity: 1, price: 120000, taxAmount: 3600, totalAmount: 123600 }],
    subTotal: 120000,
    totalGST: 3600,
    grandTotal: 123600,
    payments: [{ method: 'upi', amount: 123600 }]
  });
  const genRes = await invoiceService.generateInvoice(posOrderForInv.id, shop.user.id, shop.tenant.id, shop.primaryBranch.id);
  const posInvoice = genRes.invoice;
  const eInv = await invoiceService.generateEInvoicePayload(posInvoice.id, shop.tenant.id);
  assert.equal(eInv.Version, '1.1');
  assert.equal(eInv.DocDtls.Typ, 'INV');
  assert.equal(eInv.ItemList[0].HsnCd, '7113');
  assert.equal(eInv.ValDtls.TotInvVal, 123600);
  assert.ok(creditInv);
});

test('C6: Counter Sub-Stock Assignment, Manufacturing Multi-Stage Routing & Customer Referral Rewards', async () => {
  harness.resetAll();
  const { shop, customer, product } = await seedShop();

  // 1. Showroom Counter-to-Counter Sub-Stock Transfer
  const c1 = await counterMetalService.createCounter(shop.tenant.id, shop.primaryBranch.id, { code: 'C1', name: 'Ring Tray' });
  const c2 = await counterMetalService.createCounter(shop.tenant.id, shop.primaryBranch.id, { code: 'C2', name: 'Bridal Showcase' });
  const moved = await counterMetalService.assignOrMoveCounterStock(
    shop.tenant.id,
    shop.primaryBranch.id,
    { productId: product.id, fromCounterId: c1.id, toCounterId: c2.id, quantity: 1 },
    shop.user.id
  );
  assert.equal(moved.inventoryBalance.counterId, c2.id);

  // 2. Manufacturing Multi-Stage Routing (design -> casting -> stone_setting -> qc)
  const karigar = await manufacturingService.createKarigar(shop.tenant.id, { name: 'Ramesh Karigar', phone: '9876500112', labourRatePerGram: 500 });
  const mfo = await manufacturingService.createJobCard(
    shop.tenant.id,
    shop.primaryBranch.id,
    { karigarId: karigar.id, designName: '22K Polki Necklace', targetPurity: '22K', expectedGrossWeight: 35 },
    shop.user.id
  );
  await manufacturingService.advanceManufacturingStage(shop.tenant.id, mfo.id, { stage: 'casting' }, shop.user.id);
  await manufacturingService.advanceManufacturingStage(shop.tenant.id, mfo.id, { stage: 'stone_setting' }, shop.user.id);
  const qcStage = await manufacturingService.advanceManufacturingStage(shop.tenant.id, mfo.id, { stage: 'qc' }, shop.user.id);
  assert.equal(qcStage.currentStage, 'qc');
  assert.equal(qcStage.status, 'qc_pending');
  assert.equal(qcStage.logs.length, 3);

  // 3. Customer Referral Rewards Engine + Guardrails
  const refInfo = await loyaltyService.getOrCreateReferralCode(customer.id);
  assert.ok(refInfo.referralCode);

  const friend = await prisma.user.create({
    data: { tenantId: shop.tenant.id, name: 'Ananya Verma', phone: '9811199900', role: 'user', loyaltyPoints: 20, loyaltyTier: 'Silver' }
  });
  const reward = await loyaltyService.applyReferralCode(shop.tenant.id, friend.id, refInfo.referralCode, 50);
  assert.equal(reward.referrer.loyaltyPoints, 550);
  assert.equal(reward.referee.loyaltyPoints, 70);

  // Reject self-referral & duplicate referral
  await assert.rejects(
    () => loyaltyService.applyReferralCode(shop.tenant.id, customer.id, refInfo.referralCode, 50),
    /Self-referral is not allowed/i
  );
  await assert.rejects(
    () => loyaltyService.applyReferralCode(shop.tenant.id, friend.id, refInfo.referralCode, 50),
    /already claimed/i
  );
});
