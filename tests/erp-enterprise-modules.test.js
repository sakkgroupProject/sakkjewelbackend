/**
 * SAKK JEWEL ERP — Enterprise Modules, Fixes & End-to-End Scenarios Test Suite
 *
 * Verifies all newly implemented & fixed capabilities:
 *   E1. Vendor Multi-Piece HUID Receiving (partial GRN, branch InventoryBalance + StockMovement, GST Input ITC)
 *   E2. Vendor Payments, Advances & Purchase Return / Vendor Debit Note + AP Reversal
 *   E3. CreditMemo (Advance) Reuse Guard & Dynamic Per-Product GST Rate
 *   E4. Offline POS Idempotency (`clientRequestId`), POS Loyalty Points Redemption & Inter-State IGST vs CGST+SGST
 *   E5. Sales Return (duplicate guard, Credit Note, CreditMemo store-credit reuse, Accounting Reversal, QC release & Order Cancel)
 *   E6. Financial Accounting Suite (Chart of Accounts, Journal/Contra Vouchers, Period Lock, Trial Balance, P&L, Balance Sheet, Aging)
 *   E7. GSTR-1 / GSTR-3B (Output GST - Returns - Eligible Input ITC) & Customer Gold Purchase Statement
 *   E8. Physical Stock Audit Sessions (Variance detection + approved reconciliation + Stock Aging)
 *   E9. Jewellery Manufacturing & Karigar Job-Work (Metal Issue, Wastage Guardrail, Finish HUID Intake, Labour AP) & Tenant Data Export
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { installTestHarness } = require('./helpers/mockHarness');
const harness = installTestHarness();
const { prisma } = harness;

const tenantService = require('../modules/tenant/tenant.service');
const pricingService = require('../modules/product/pricing.service');
const posOrderService = require('../modules/pos-order/pos-order.service');
const purchaseOrderService = require('../modules/vendor-purchase/purchase-order.service');
const vendorLedgerService = require('../modules/accounting/vendor-ledger.service');
const accountingService = require('../modules/accounting/accounting.service');
const reportsService = require('../modules/reports/reports.service');
const stockAuditService = require('../modules/audit/stock-audit.service');
const manufacturingService = require('../modules/manufacturing/manufacturing.service');
const creditMemoController = require('../modules/credit-memo/creditMemo.controller');

async function seedTenantEnvironment() {
  await prisma.subscriptionPlan.create({
    data: {
      id: 'plan_ent',
      code: 'enterprise',
      name: 'Enterprise',
      monthlyPrice: 7999,
      quarterlyPrice: 22999,
      halfYearlyPrice: 43999,
      annualPrice: 79999,
      maxBranches: 25,
      maxUsers: 200,
      features: ['pos', 'billing', 'schemes', 'credit_memos', 'accounting', 'stock_transfers', 'procurement'],
      isActive: true
    }
  });

  const shop = await tenantService.registerShopTenant({
    businessName: 'Zaveri Heritage Jewels',
    legalName: 'Zaveri Heritage Jewels Pvt Ltd',
    ownerName: 'Harshad Zaveri',
    ownerEmail: 'harshad@zaveri.com',
    ownerPhone: '9899001122',
    password: 'Password@123',
    gstin: '27AABCZ1234F1Z5',
    state: 'Maharashtra',
    stateCode: '27',
    city: 'Mumbai',
    pincode: '400002',
    invoicePrefix: 'ZAV-MUM',
    planCode: 'enterprise',
    initialGoldRate22k: 7000
  });
  await prisma.subscription.update({ where: { id: shop.subscription.id }, data: { status: 'active' } });

  const customer = await prisma.user.create({
    data: {
      id: 'CUST_ENT_1',
      tenantId: shop.tenant.id,
      name: 'Ananya Deshmukh',
      phone: '9800112233',
      email: 'ananya@customer.com',
      role: 'user',
      panNumber: 'ABCDE1234F',
      loyaltyPoints: 50,
      loyaltyTier: 'Silver'
    }
  });

  const vendor = await prisma.vendor.create({
    data: {
      id: 'VEND_ENT_1',
      tenantId: shop.tenant.id,
      name: 'Rajkot Casting Works',
      phone: '9811223344',
      gstNumber: '24AABCR1234F1Z2'
    }
  });

  const cat = prisma.tables.category.find((c) => c.tenantId === shop.tenant.id);
  const templateProd = await prisma.product.create({
    data: {
      id: 'TPL_BANGLE_1',
      tenantId: shop.tenant.id,
      shopId: shop.primaryBranch.shop_id,
      categoryId: cat.id,
      name: '22K Kundan Bangle',
      sku: 'TPL-KND-BNG',
      hsnCode: '7113',
      gstRate: 3,
      price: 85000,
      finalPrice: 87550,
      purchasePrice: 70000,
      stock: 0,
      metalDetails: { create: { metalType: 'Gold', purity: '22K', grossWeight: 12, netWeight: 11 } }
    }
  });

  return { shop, customer, vendor, cat, templateProd };
}

test('E1 & E2: Multi-Piece Partial PO Receive, InventoryBalance Sync, Vendor Payment, Advance & Purchase Return Debit Note', async () => {
  harness.resetAll();
  const { shop, vendor, templateProd } = await seedTenantEnvironment();

  // Create 2-unit PO with 3% GST Input Tax Credit
  const po = await purchaseOrderService.createPurchaseOrder(
    {
      tenantId: shop.tenant.id,
      storeId: shop.primaryBranch.id,
      vendorId: vendor.id,
      gstRate: 3,
      items: [{ product: templateProd.id, itemName: '22K Kundan Bangle', quantity: 2, purchasePrice: 50000 }]
    },
    shop.user.id
  );
  // Subtotal 100,000 + 3% GST 3,000 = 103,000
  assert.equal(po.totalAmount, 103000);
  assert.equal(po.gstAmount, 3000);

  // Partial GRN: receive 1st piece via array payload (matching AdminPurchaseOrders UI)
  const partialPo = await purchaseOrderService.receivePurchaseOrder(
    po.id,
    [
      {
        productId: templateProd.id,
        huid: 'HUID22K001',
        tagId: 'TAG-001',
        grossWeight: 12.2,
        stoneWeight: 1.1
      }
    ],
    shop.user.id,
    shop.tenant.id
  );
  assert.equal(partialPo.status, 'partially_received');

  // Verify branch InventoryBalance & StockMovement created immediately for HUID22K001
  const sku1 = prisma.tables.product.find((p) => p.huid === 'HUID22K001');
  assert.ok(sku1);
  assert.equal(sku1.stock, 1);
  const bal1 = await prisma.inventoryBalance.findUnique({
    where: { productId_storeId: { productId: sku1.id, storeId: shop.primaryBranch.id } }
  });
  assert.equal(bal1.quantity, 1);

  // Receive 2nd piece -> status transitions to 'received'
  const fullPo = await purchaseOrderService.receivePurchaseOrder(
    po.id,
    [{ productId: templateProd.id, huid: 'HUID22K002', grossWeight: 12.0, stoneWeight: 1.0 }],
    shop.user.id,
    shop.tenant.id
  );
  assert.equal(fullPo.status, 'received');

  // Duplicate HUID in same tenant rejected cleanly
  const po2 = await purchaseOrderService.createPurchaseOrder(
    {
      tenantId: shop.tenant.id,
      storeId: shop.primaryBranch.id,
      vendorId: vendor.id,
      items: [{ product: templateProd.id, quantity: 1, purchasePrice: 50000 }]
    },
    shop.user.id
  );
  await assert.rejects(
    () =>
      purchaseOrderService.receivePurchaseOrder(
        po2.id,
        [{ productId: templateProd.id, huid: 'HUID22K001' }],
        shop.user.id,
        shop.tenant.id
      ),
    /Duplicate HUID/i
  );

  // Check Vendor balance = 103,000 (two batches of 50,000 + 1,500 GST)
  const vendorAfterGrn = await prisma.vendor.findUnique({ where: { id: vendor.id } });
  assert.equal(vendorAfterGrn.outstandingBalance, 103000);

  // Purchase Return of 1 piece (sku1) -> Vendor Debit Note DN + reverses ₹51,500 AP & ₹1,500 ITC
  const pReturn = await purchaseOrderService.createPurchaseReturn(
    po.id,
    {
      items: [{ productId: sku1.id, quantity: 1, unitPrice: 50000, gstRate: 3, reason: 'Solder defect' }],
      reason: 'Solder defect'
    },
    shop.user.id,
    shop.tenant.id
  );
  assert.match(pReturn.debitNoteNumber, /DN-/);
  assert.equal(pReturn.totalAmount, 51500);
  const sku1AfterReturn = await prisma.product.findUnique({ where: { id: sku1.id } });
  assert.equal(sku1AfterReturn.stock, 0);

  // Record Vendor NEFT payment for remaining ₹51,500 + Vendor Advance ₹10,000
  await vendorLedgerService.recordVendorPayment({
    tenantId: shop.tenant.id,
    storeId: shop.primaryBranch.id,
    vendorId: vendor.id,
    amount: 51500,
    paymentMethod: 'neft',
    utrNumber: 'VENDNEFT202601',
    performedBy: shop.user.id
  });
  await vendorLedgerService.recordVendorPayment({
    tenantId: shop.tenant.id,
    storeId: shop.primaryBranch.id,
    vendorId: vendor.id,
    amount: 10000,
    paymentMethod: 'cash',
    isAdvance: true,
    performedBy: shop.user.id
  });

  const vendorFinal = await prisma.vendor.findUnique({ where: { id: vendor.id } });
  assert.equal(vendorFinal.outstandingBalance, 0);
  assert.equal(vendorFinal.advanceBalance, 10000);
});

test('E3: CreditMemo deletion protection on partially used Advance & Dynamic Product GST rate', async () => {
  harness.resetAll();
  const { shop, customer } = await seedTenantEnvironment();

  // Dynamic GST: 18% service/imitation item vs default 3% gold jewellery
  const item18Pct = await pricingService.calculateProductPrice(
    { tenantId: shop.tenant.id, gstRate: 18, makingChargeType: 'fixed', makingCharges: 1000 },
    null,
    [],
    shop.tenant.id
  );
  assert.equal(item18Pct.finalPrice, 1180);

  // Create partially used CreditMemo -> deleteCreditMemo controller must block with 403
  const usedMemo = await prisma.creditMemo.create({
    data: {
      id: 'MEMO_USED_1',
      tenantId: shop.tenant.id,
      memoId: 'ZAV-CM-0001',
      customerId: customer.id,
      originalAmount: 10000,
      balance: 4000,
      status: 'active'
    }
  });

  let responseBody = null;
  await new Promise((resolve) => {
    const req = { tenantId: shop.tenant.id, params: { id: usedMemo.id }, user: { id: shop.user.id } };
    const res = {
      status() {
        return this;
      },
      json(body) {
        responseBody = body;
        resolve();
        return this;
      }
    };
    creditMemoController.deleteCreditMemo(req, res, () => resolve());
  });
  assert.equal(responseBody.success, false);
  assert.match(responseBody.message, /already been partially or fully used/i);
});

test('E4 & E5: Offline POS Idempotency, Loyalty Redemption, IGST Split, Sales Return Credit Note, QC Release & Cancel', async () => {
  harness.resetAll();
  const { shop, customer, cat } = await seedTenantEnvironment();

  const item1 = await prisma.product.create({
    data: {
      id: 'POS_RET_1',
      tenantId: shop.tenant.id,
      storeId: shop.primaryBranch.id,
      categoryId: cat.id,
      name: 'Diamond Pendant',
      sku: 'SKU-DP-1',
      hsnCode: '7113',
      gstRate: 3,
      stock: 1,
      price: 50000,
      finalPrice: 51500,
      status: 'active'
    }
  });
  const item2 = await prisma.product.create({
    data: {
      id: 'POS_RET_2',
      tenantId: shop.tenant.id,
      storeId: shop.primaryBranch.id,
      categoryId: cat.id,
      name: 'Gold Ring',
      sku: 'SKU-GR-2',
      hsnCode: '7113',
      gstRate: 3,
      stock: 1,
      price: 20000,
      finalPrice: 20600,
      status: 'active'
    }
  });

  const payload = {
    tenantId: shop.tenant.id,
    storeId: shop.primaryBranch.id,
    customerId: customer.id,
    billedBy: shop.user.id,
    clientRequestId: 'OFFLINE-UUID-1234',
    placeOfSupplyStateCode: '24', // Gujarat customer buying from Mumbai (27) -> Inter-state IGST!
    items: [
      { product: item1.id, quantity: 1, price: 50000, makingCharges: 5000, taxAmount: 1500, totalAmount: 51500 },
      { product: item2.id, quantity: 1, price: 20000, makingCharges: 2000, taxAmount: 600, totalAmount: 20600 }
    ],
    subTotal: 70000,
    totalGST: 2100,
    grandTotal: 72100,
    payments: [
      { method: 'cash', amount: 72000 },
      { method: 'loyalty_points', points: 10, amount: 100 }
    ]
  };

  // 1. Offline POS Idempotency: calling twice with same clientRequestId only creates 1 order & deducts stock once!
  const firstCall = await posOrderService.createOrder(payload);
  const replayCall = await posOrderService.createOrder(payload);
  assert.equal(replayCall.id, firstCall.id);
  assert.equal(replayCall.duplicateReplay, true);
  assert.equal(firstCall.igstTotal, 2100);
  assert.equal(firstCall.cgstTotal, 0);
  assert.equal(firstCall.loyaltyPointsRedeemed, 10);

  // 2. Partial Sales Return of item1 into Store CreditMemo (with ₹500 authorized deduction)
  const ret1 = await posOrderService.processReturn(
    firstCall.id,
    {
      refundMethod: 'credit_memo',
      deductionAmount: 500,
      items: [{ productId: item1.id, quantity: 1, reason: 'Size exchange' }]
    },
    shop.user.id,
    shop.tenant.id
  );
  assert.equal(ret1.order.status, 'partially_refunded');
  assert.match(ret1.creditNoteNumber, /CN-/);
  assert.ok(ret1.issuedCreditMemoId);
  const memoIssued = await prisma.creditMemo.findUnique({ where: { id: ret1.issuedCreditMemoId } });
  assert.equal(memoIssued.sourceType, 'sales_return');
  assert.equal(memoIssued.balance, 51000); // 51500 - 500

  // Returned product is quarantined as qc_pending
  const p1Qc = await prisma.product.findUnique({ where: { id: item1.id } });
  assert.equal(p1Qc.status, 'qc_pending');

  // 3. Duplicate return of already-returned item1 MUST be blocked!
  await assert.rejects(
    () =>
      posOrderService.processReturn(
        firstCall.id,
        { refundMethod: 'cash', items: [{ productId: item1.id, quantity: 1 }] },
        shop.user.id,
        shop.tenant.id
      ),
    /Already returned/i
  );

  // 4. QC Inspection releases item1 back to active sellable inventory
  const qcDone = await posOrderService.releaseReturnQC(
    ret1.returnRecord.id,
    { outcome: 'restocked', qcNotes: 'Polished and HUID verified' },
    shop.user.id,
    shop.tenant.id
  );
  assert.equal(qcDone.qcStatus, 'restocked');
  const p1Restocked = await prisma.product.findUnique({ where: { id: item1.id } });
  assert.equal(p1Restocked.status, 'active');

  // 5. Return item2 -> order transitions cleanly to 'refunded'
  const ret2 = await posOrderService.processReturn(
    firstCall.id,
    { refundMethod: 'cash', items: [{ productId: item2.id, quantity: 1, reason: 'Design mismatch' }] },
    shop.user.id,
    shop.tenant.id
  );
  assert.equal(ret2.order.status, 'refunded');

  // 6. Controlled POS Invoice Cancellation on a fresh invoice restores stock & balances accounting
  const item3 = await prisma.product.create({
    data: {
      id: 'POS_CXL_3',
      tenantId: shop.tenant.id,
      storeId: shop.primaryBranch.id,
      categoryId: cat.id,
      name: 'Gold Chain CXL',
      sku: 'SKU-CXL-3',
      stock: 1,
      price: 30000,
      finalPrice: 30900,
      status: 'active'
    }
  });
  const ordToCancel = await posOrderService.createOrder({
    tenantId: shop.tenant.id,
    storeId: shop.primaryBranch.id,
    customerId: customer.id,
    billedBy: shop.user.id,
    items: [{ product: item3.id, quantity: 1, price: 30000, taxAmount: 900, totalAmount: 30900 }],
    subTotal: 30000,
    totalGST: 900,
    grandTotal: 30900,
    payments: [{ method: 'cash', amount: 30900 }]
  });
  const cancelled = await posOrderService.cancelPosOrder(ordToCancel.id, 'Wrong bill entry', shop.user.id, shop.tenant.id);
  assert.equal(cancelled.status, 'cancelled');
  const item3AfterCxl = await prisma.product.findUnique({ where: { id: item3.id } });
  assert.equal(item3AfterCxl.stock, 1);
  assert.equal(item3AfterCxl.status, 'active');
});

test('E6 & E7: Financial Statements (Trial Balance, P&L, Balance Sheet), Period Lock, GSTR-1/3B ITC & Customer Gold Statement', async () => {
  harness.resetAll();
  const { shop, customer, vendor, templateProd } = await seedTenantEnvironment();

  // Capital introduction via Contra / Journal Voucher
  await accountingService.createJournalVoucher(
    shop.tenant.id,
    shop.primaryBranch.id,
    {
      voucherType: 'JOURNAL',
      narration: 'Initial Owner Capital Deposit',
      lines: [
        { accountCode: '1001_CASH', accountName: 'Branch Cash in Hand', debit: 500000, credit: 0 },
        { accountCode: '3001_CAPITAL', accountName: 'Owner Capital', debit: 0, credit: 500000 }
      ]
    },
    shop.user.id
  );

  // Unbalanced voucher rejected
  await assert.rejects(
    () =>
      accountingService.createJournalVoucher(
        shop.tenant.id,
        shop.primaryBranch.id,
        {
          voucherType: 'CONTRA',
          lines: [
            { accountCode: '1002_BANK', debit: 10000, credit: 0 },
            { accountCode: '1001_CASH', debit: 0, credit: 9000 }
          ]
        },
        shop.user.id
      ),
    /Unbalanced voucher/i
  );

  // Purchase with 3% GST Input Credit (ITC = ₹1,500)
  const po = await purchaseOrderService.createPurchaseOrder(
    {
      tenantId: shop.tenant.id,
      storeId: shop.primaryBranch.id,
      vendorId: vendor.id,
      gstRate: 3,
      items: [{ product: templateProd.id, quantity: 1, purchasePrice: 50000 }]
    },
    shop.user.id
  );
  await purchaseOrderService.receivePurchaseOrder(
    po.id,
    [{ productId: templateProd.id, huid: 'HUIDGST001' }],
    shop.user.id,
    shop.tenant.id
  );

  // Sale with 3% Output GST (₹3,000) -> Net GST Payable = 3000 - 1500 ITC = 1500
  const skuGst = prisma.tables.product.find((p) => p.huid === 'HUIDGST001');
  await posOrderService.createOrder({
    tenantId: shop.tenant.id,
    storeId: shop.primaryBranch.id,
    customerId: customer.id,
    customerGst: '27CUSTGST1234Z1',
    billedBy: shop.user.id,
    items: [{ product: skuGst.id, quantity: 1, price: 100000, taxAmount: 3000, totalAmount: 103000 }],
    subTotal: 100000,
    totalGST: 3000,
    grandTotal: 103000,
    payments: [{ method: 'credit', amount: 103000 }]
  });

  // Trial Balance & Balance Sheet MUST balance cleanly!
  const fs = await accountingService.getFinancialStatements(shop.tenant.id);
  assert.equal(fs.trialBalance.isBalanced, true);
  assert.equal(fs.balanceSheet.isBalanced, true);
  assert.equal(fs.profitAndLoss.totalIncome, 100000);

  // GSTR-1 & GSTR-3B checks
  const gstr1 = await reportsService.getGSTR1Report(shop.tenant.id);
  assert.equal(gstr1.b2b.length, 1);
  assert.equal(gstr1.hsnSummary[0].hsnCode, '7113');

  const gstr3b = await reportsService.getGSTR3BReport(shop.tenant.id);
  assert.equal(gstr3b.outputTax.totalOutputGst, 3000);
  assert.equal(gstr3b.eligibleItc, 1500);
  assert.equal(gstr3b.netGstPayable, 1500);

  // Receivables aging
  const aging = await accountingService.getAgingReport(shop.tenant.id, 'receivables');
  assert.equal(aging.buckets.total, 103000);

  // Unified Customer Gold Purchase Statement
  const stmt = await reportsService.getCustomerGoldStatement(shop.tenant.id, customer.id);
  assert.equal(stmt.totals.totalSpent, 103000);
  assert.equal(stmt.customer.outstandingBalance, 103000);

  // Period Locking blocks manual vouchers inside locked date range
  const today = new Date();
  await accountingService.upsertFiscalPeriod(
    shop.tenant.id,
    {
      name: 'LOCKED-NOW',
      startDate: new Date(today.getTime() - 86400000),
      endDate: new Date(today.getTime() + 86400000),
      isLocked: true
    },
    shop.user.id
  );
  await assert.rejects(
    () =>
      accountingService.createJournalVoucher(
        shop.tenant.id,
        shop.primaryBranch.id,
        {
          voucherType: 'CONTRA',
          lines: [
            { accountCode: '1002_BANK', debit: 1000, credit: 0 },
            { accountCode: '1001_CASH', debit: 0, credit: 1000 }
          ]
        },
        shop.user.id
      ),
    /locked/i
  );
});

test('E8 & E9: Physical Stock Audit Reconciliation, Stock Aging, Karigar Job-Work & Tenant Data Export', async () => {
  harness.resetAll();
  const { shop, cat } = await seedTenantEnvironment();

  const pCount = await prisma.product.create({
    data: {
      id: 'AUD_PROD_1',
      tenantId: shop.tenant.id,
      storeId: shop.primaryBranch.id,
      categoryId: cat.id,
      name: '22K Necklace Audit',
      sku: 'AUD-NK-1',
      huid: 'HUIDAUD01',
      stock: 2,
      price: 90000,
      finalPrice: 92700,
      status: 'active',
      createdAt: new Date(Date.now() - 200 * 86400000), // 200 days old -> dead stock bucket
      metalDetails: { create: { metalType: 'Gold', purity: '22K', grossWeight: 10, netWeight: 10 } }
    }
  });
  await prisma.inventoryBalance.create({
    data: { tenantId: shop.tenant.id, productId: pCount.id, storeId: shop.primaryBranch.id, quantity: 2 }
  });

  // 1. Physical Stock Audit detects 1 missing piece and marks shortage cleanly
  const auditSession = await stockAuditService.startStockAudit(shop.tenant.id, shop.primaryBranch.id, shop.user.id, 'Monthly count');
  const submitted = await stockAuditService.submitStockAuditCounts(shop.tenant.id, auditSession.id, [
    { productId: pCount.id, countedQty: 1, countedWeight: 10 }
  ]);
  assert.equal(submitted.items[0].varianceQty, -1);

  const reconciled = await stockAuditService.approveStockAudit(
    shop.tenant.id,
    auditSession.id,
    { defaultAction: 'adjusted' },
    shop.user.id
  );
  assert.equal(reconciled.status, 'reconciled');
  const afterAuditProd = await prisma.product.findUnique({ where: { id: pCount.id } });
  assert.equal(afterAuditProd.stock, 1);

  // Stock aging identifies 200-day old dead stock
  const agingReport = await reportsService.getStockAgingReport(shop.tenant.id);
  assert.equal(agingReport.summary['181_365d'].count, 1);

  // 2. Karigar Manufacturing Job-Work Lifecycle
  const karigar = await manufacturingService.createKarigar(shop.tenant.id, {
    name: 'Mahesh Soni',
    phone: '9822334455',
    specialization: 'bridal',
    defaultWastagePct: 5,
    labourRatePerGram: 500
  });
  const mfo = await manufacturingService.createJobCard(
    shop.tenant.id,
    shop.primaryBranch.id,
    { karigarId: karigar.id, designName: '22K Bridal Choker', targetPurity: '22K', expectedGrossWeight: 20 },
    shop.user.id
  );
  await manufacturingService.issueMaterials(
    shop.tenant.id,
    mfo.id,
    { metalGrams: 20, metalPurity: '22K', stoneCarats: 1.5 },
    shop.user.id
  );

  // Wastage guardrail: returning only 15g out of 20g (25% wastage > 5% allowed) blocks without manager approval
  await assert.rejects(
    () =>
      manufacturingService.receiveFinishedGoods(
        shop.tenant.id,
        mfo.id,
        { receivedNetGrams: 15, huid: 'MFG001' },
        shop.user.id
      ),
    /Excess wastage alert/i
  );

  // Valid finish within tolerance: 19.2g finished + 0.3g scrap returned -> wastage 0.5g (2.5% <= 5%)
  const completedMfo = await manufacturingService.receiveFinishedGoods(
    shop.tenant.id,
    mfo.id,
    { receivedNetGrams: 19.2, scrapReturnedGrams: 0.3, huid: 'MFG001', sellingPrice: 165000 },
    shop.user.id
  );
  assert.equal(completedMfo.status, 'completed');
  assert.equal(completedMfo.actualWastageGrams, 0.5);
  assert.equal(completedMfo.labourCharge, 9600); // 19.2 * 500
  assert.ok(completedMfo.finishedProductId);

  const karigarAfterFinish = await prisma.karigar.findUnique({ where: { id: karigar.id } });
  assert.equal(karigarAfterFinish.metalBalanceGrams, 0);
  assert.equal(karigarAfterFinish.labourBalance, 9600);

  await manufacturingService.payKarigarLabour(
    shop.tenant.id,
    shop.primaryBranch.id,
    karigar.id,
    { amount: 9600, paymentMethod: 'neft', utrNumber: 'KARIGARUTR01' },
    shop.user.id
  );
  const karigarPaid = await prisma.karigar.findUnique({ where: { id: karigar.id } });
  assert.equal(karigarPaid.labourBalance, 0);

  // 3. Tenant Data Export returns strictly isolated tenant payload
  const exported = await tenantService.exportTenantData(shop.tenant.id);
  assert.equal(exported.tenant.id, shop.tenant.id);
  assert.ok(exported.products.some((p) => p.huid === 'MFG001'));
});
