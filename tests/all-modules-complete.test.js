const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { installTestHarness } = require('./helpers/mockHarness');

const harness = installTestHarness();
const { prisma, cacheHelper, setRazorpayMode } = harness;

const bannerService = require('../modules/banner/banner.service');
const categoryService = require('../modules/category/category.service');
const contactService = require('../modules/contact/contact.service');
const couponController = require('../modules/coupon/coupon.controller');
const couponService = require('../modules/coupon/coupon.service');
const diamondRateController = require('../modules/diamond-rate/diamondRate.controller');
const goldRateService = require('../modules/gold-rate/gold-rate.service');
const reviewService = require('../modules/review/review.service');
const storeService = require('../modules/store/store.service');
const adminService = require('../modules/admin/admin.service');
const customOrderController = require('../modules/order/customOrder.controller');
const paymentService = require('../modules/payment/payment.service');
const userService = require('../modules/user/user.service');
const customerLedgerService = require('../modules/accounting/customer-ledger.service');
const vendorService = require('../modules/vendor-purchase/vendor.service');
const auditService = require('../modules/audit/audit.service');
const branchService = require('../modules/branch/branch.service');
const tenantService = require('../modules/tenant/tenant.service');
const { generateOTP } = require('../utils/hash');
const {
  generateInvoiceNumber,
  generateCreditMemoNumber,
  generateRepairVoucherNumber,
  generateImitationOrderNumber,
  generateSchemeNumber
} = require('../utils/invoiceNumberGenerator');

const makeRes = () => {
  const res = {
    statusCode: 200,
    body: null,
    status(c) {
      this.statusCode = c;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    }
  };
  return res;
};

const runHandler = async (handler, req) => {
  const res = makeRes();
  let nextErr = null;
  await handler(req, res, (err) => {
    nextErr = err || null;
  });
  if (nextErr) throw nextErr;
  return res;
};

async function seedTwoShops() {
  harness.resetAll();
  const plan = await prisma.subscriptionPlan.create({
    data: {
      code: 'ENTERPRISE',
      name: 'Enterprise Plan',
      monthlyPrice: 4999,
      annualPrice: 49990,
      maxBranches: 10,
      maxUsers: 50,
      maxProducts: 5000,
      features: { multi_branch: true, accounting: true, wholesale: true },
      isActive: true
    }
  });

  const regA = await tenantService.registerShopTenant({
    businessName: 'Aurelia Jewellers',
    ownerName: 'Aarav Shah',
    ownerPhone: '9822000001',
    ownerEmail: 'owner@aurelia.test',
    password: 'Password@123',
    gstin: '27AAAAA1111A1Z5',
    city: 'Mumbai',
    state: 'Maharashtra',
    branchName: 'Aurelia Flagship',
    planCode: 'ENTERPRISE'
  });

  const regB = await tenantService.registerShopTenant({
    businessName: 'Kundan Heritage',
    ownerName: 'Vikram Mehta',
    ownerPhone: '9822000002',
    ownerEmail: 'owner@kundan.test',
    password: 'Password@123',
    gstin: '24BBBBB2222B1Z5',
    city: 'Ahmedabad',
    state: 'Gujarat',
    branchName: 'Kundan Main',
    planCode: 'ENTERPRISE'
  });

  await prisma.subscription.updateMany({ where: { tenantId: regA.tenant.id }, data: { planId: plan.id, status: 'active' } });
  await prisma.subscription.updateMany({ where: { tenantId: regB.tenant.id }, data: { planId: plan.id, status: 'active' } });

  return {
    tenantA: regA.tenant,
    ownerA: regA.user,
    branchA: regA.primaryBranch,
    tenantB: regB.tenant,
    ownerB: regB.user,
    branchB: regB.primaryBranch
  };
}

test('M1: Banner CRUD, null-date active query fix & cross-tenant isolation', async () => {
  const { tenantA, tenantB } = await seedTwoShops();

  const b1 = await bannerService.createBanner(
    { title: 'Bridal Gold', link: '/gold', type: 'home_main', order: 1 },
    '/tmp/b1.jpg',
    tenantA.id
  );
  assert.equal(b1.tenantId, tenantA.id);
  assert.equal(b1.status, 'active');

  // Active banners must match banners created with null startDate/endDate
  const activeA = await bannerService.getActiveBanners(null, tenantA.id);
  assert.equal(activeA.length, 1);
  assert.equal(activeA[0].id, b1.id);

  const activeB = await bannerService.getActiveBanners(null, tenantB.id);
  assert.equal(activeB.length, 0);

  const paged = await bannerService.getAllBanners({ page: 1, limit: 10 }, tenantA.id);
  assert.equal(paged.total, 1);

  const updated = await bannerService.updateBanner(b1.id, { title: 'Bridal Diamond', status: 'inactive' }, '/tmp/b1-new.jpg', tenantA.id);
  assert.equal(updated.title, 'Bridal Diamond');

  await assert.rejects(
    () => bannerService.updateBanner(b1.id, { title: 'Hijack' }, null, tenantB.id),
    /Banner not found/
  );
  await assert.rejects(
    () => bannerService.deleteBanner(b1.id, tenantB.id),
    /Banner not found/
  );

  await bannerService.deleteBanner(b1.id, tenantA.id);
  const afterDel = await bannerService.getAllBanners({}, tenantA.id);
  assert.equal(afterDel.length, 0);
});

test('M2: Category CRUD, slugify, duplicate conflict & cross-tenant isolation', async () => {
  const { tenantA, tenantB } = await seedTwoShops();

  const catA = await categoryService.createCategory(
    { name: 'Necklace Sets', description: '22K Bridal Sets', order: 1 },
    { path: '/tmp/cat.jpg' },
    tenantA.id
  );
  assert.equal(catA.slug, 'necklace-sets');

  // Same name in Tenant B must succeed (tenant-isolated)
  const catB = await categoryService.createCategory({ name: 'Necklace Sets' }, null, tenantB.id);
  assert.equal(catB.tenantId, tenantB.id);

  // Duplicate in same tenant rejected
  await assert.rejects(
    () => categoryService.createCategory({ name: 'Necklace Sets' }, null, tenantA.id),
    /already exists/
  );

  const listA = await categoryService.getAllCategories({ page: 1, limit: 20, isActive: 'true' }, tenantA.id);
  assert.ok(listA.total >= 1);
  assert.ok(listA.items.some((c) => c.id === catA.id));

  const updA = await categoryService.updateCategory(catA.id, { name: 'Royal Necklaces', removeImage: 'true' }, null, tenantA.id);
  assert.equal(updA.slug, 'royal-necklaces');
  assert.equal(updA.imageUrl, null);

  await assert.rejects(() => categoryService.getCategoryById(catA.id, tenantB.id), /Category not found/);
  await categoryService.deleteCategory(catA.id, tenantA.id);
});

test('M3: Contact inquiries CRUD & tenant isolation', async () => {
  const { tenantA, tenantB } = await seedTwoShops();

  await assert.rejects(() => contactService.submitInquiry({ fullName: 'Test', message: 'Hi' }, null), /Tenant context/);

  const inq = await contactService.submitInquiry(
    { fullName: 'Meera', email: 'meera@test.com', phone: '9876500001', purpose: 'Bridal Appointment', message: 'Looking for Kundan set' },
    tenantA.id
  );
  assert.equal(inq.tenantId, tenantA.id);

  const pageA = await contactService.getAllInquiries({ page: 1, limit: 5 }, tenantA.id);
  assert.equal(pageA.total, 1);
  const listB = await contactService.getAllInquiries({}, tenantB.id);
  assert.equal(listB.length, 0);

  await assert.rejects(() => contactService.deleteInquiry(inq.id, tenantB.id), /Inquiry not found/);
  await contactService.deleteInquiry(inq.id, tenantA.id);
});

test('M4: Coupon CRUD, percentage maxDiscount cap, fixed discount, expiry/limit guards & tenant isolation', async () => {
  const { tenantA, ownerA, tenantB, ownerB } = await seedTwoShops();

  const futureDate = new Date(Date.now() + 7 * 86400000).toISOString();
  const pastDate = new Date(Date.now() - 86400000).toISOString();

  const createRes = await runHandler(couponController.createCoupon, {
    tenantId: tenantA.id,
    body: {
      code: 'FESTIVE10',
      discountType: 'percentage',
      discountValue: 10,
      maxDiscount: 2000,
      minPurchase: 10000,
      usageLimit: 5,
      isActive: true,
      expiryDate: futureDate
    }
  });
  assert.equal(createRes.statusCode, 201);
  const couponId = createRes.body.data.id;

  // Validate capped percentage discount (10% of 50000 = 5000, capped at 2000)
  const valRes = await runHandler(couponController.validateCoupon, {
    tenantId: tenantA.id,
    user: ownerA,
    body: { code: 'FESTIVE10', cartTotal: 50000 }
  });
  assert.equal(valRes.body.data.discountAmount, 2000);

  // Below minPurchase
  await assert.rejects(
    () => couponService.validateCoupon('FESTIVE10', ownerA.id, 5000, tenantA.id),
    /Minimum purchase/
  );

  // Cross-tenant coupon check fails
  await assert.rejects(
    () => couponService.validateCoupon('FESTIVE10', ownerB.id, 50000, tenantB.id),
    /Invalid or inactive coupon/
  );

  // Update to expired and verify block
  await runHandler(couponController.updateCoupon, {
    tenantId: tenantA.id,
    params: { id: couponId },
    body: { expiryDate: pastDate }
  });
  await assert.rejects(
    () => couponService.validateCoupon('FESTIVE10', ownerA.id, 50000, tenantA.id),
    /expired/
  );

  const listRes = await runHandler(couponController.getCoupons, {
    tenantId: tenantA.id,
    user: ownerA,
    tenantMembership: { roleCode: 'business_owner' },
    query: { page: 1, limit: 10 }
  });
  assert.equal(listRes.body.data.pagination.totalItems, 1);

  await runHandler(couponController.deleteCoupon, { tenantId: tenantA.id, params: { id: couponId } });
});

test('M5: Diamond Rate CRUD & tenant isolation', async () => {
  const { tenantA, ownerA, tenantB } = await seedTwoShops();

  const addRes = await runHandler(diamondRateController.addRate, {
    tenantId: tenantA.id,
    user: ownerA,
    body: { cut: 'Excellent', color: 'EF', clarity: 'VVS1', ratePerCarat: 68000 }
  });
  assert.equal(addRes.statusCode, 201);
  const rateId = addRes.body.data.id;

  const listA = await runHandler(diamondRateController.getLatestRates, {
    tenantId: tenantA.id,
    query: { cut: 'Excellent', page: 1, limit: 10 }
  });
  assert.equal(listA.body.data.pagination.totalItems, 1);

  const listB = await runHandler(diamondRateController.getLatestRates, {
    tenantId: tenantB.id,
    query: {}
  });
  assert.equal(listB.body.data.length, 0);

  await runHandler(diamondRateController.updateRate, {
    tenantId: tenantA.id,
    user: ownerA,
    params: { id: rateId },
    body: { ratePerCarat: 71000 }
  });

  await assert.rejects(
    () => runHandler(diamondRateController.deleteRate, { tenantId: tenantB.id, params: { id: rateId } }),
    /Diamond rate not found/
  );

  await runHandler(diamondRateController.deleteRate, { tenantId: tenantA.id, params: { id: rateId } });
});

test('M6: Gold Rate 22K auto-derivation, scheme replica sync, history & tenant isolation', async () => {
  const { tenantA, tenantB } = await seedTwoShops();

  await goldRateService.updateRate({
    tenantId: tenantA.id,
    metal: 'Gold',
    purity: '22K',
    ratePerGram: 7700,
    syncWithReplica: true
  });

  const ratesA = await goldRateService.getCurrentRates(tenantA.id);
  const r24 = ratesA.find((r) => r.purity === '24K');
  const r18 = ratesA.find((r) => r.purity === '18K');
  assert.ok(r24 && r24.ratePerGram === 8400);
  assert.ok(r18 && r18.ratePerGram === 6300);

  const schemeRatesA = await goldRateService.getSchemeCurrentRates(tenantA.id);
  assert.ok(schemeRatesA.length >= 6);

  const ratesB = await goldRateService.getCurrentRates(tenantB.id);
  assert.ok(ratesB.every((r) => r.tenantId === tenantB.id && r.ratePerGram !== 7700));

  const history = await goldRateService.getRateHistory('gold', 7, tenantA.id);
  assert.ok(history.length >= 6);

  await goldRateService.deleteRate('gold', '18K', tenantA.id);
  await goldRateService.deleteSchemeRate('gold', '18K', tenantA.id);
});

test('M7: Review profanity check, verified purchase badge, approve rating aggregation & isolation', async () => {
  const { tenantA, ownerA, branchA, tenantB } = await seedTwoShops();

  const custA = await userService.createQuickCustomer(
    { name: 'Riya Kapoor', phone: '9811112222', email: 'riya@test.com' },
    tenantA.id,
    branchA.id
  );
  const prod = await prisma.product.create({
    data: {
      tenantId: tenantA.id,
      shopId: branchA.shop_id,
      name: 'Solitaire Ring',
      sku: 'RING-REV-1',
      tagId: 'TAG-REV-1',
      price: 50000,
      stock: 2
    }
  });

  await prisma.order.create({
    data: {
      tenantId: tenantA.id,
      storeId: branchA.id,
      userId: custA.id,
      orderNumber: 'ORD-REV-1',
      orderStatus: 'delivered',
      paymentStatus: 'completed',
      grandTotal: 50000,
      items: { create: [{ productId: prod.id, quantity: 1, price: 50000, total: 50000 }] }
    }
  });

  // Profanity rejected
  await assert.rejects(
    () => reviewService.createReview({ tenantId: tenantA.id, user: custA.id, product: prod.id, rating: 5, title: 'Bad shit', comment: 'No' }),
    /inappropriate language/
  );

  // Verified purchase review created
  const rev = await reviewService.createReview({
    tenantId: tenantA.id,
    user: custA.id,
    product: prod.id,
    rating: 5,
    title: 'Stunning Ring',
    comment: 'Excellent hallmark finish'
  });
  assert.equal(rev.isVerifiedPurchase, true);
  assert.equal(rev.status, 'pending');

  // Approve updates product rating & numReviews
  await reviewService.approveReview(rev.id, tenantA.id);
  const prodAfter = await prisma.product.findUnique({ where: { id: prod.id } });
  assert.equal(prodAfter.rating, 5);
  assert.equal(prodAfter.numReviews, 1);

  const pub = await reviewService.getProductReviews(prod.id, {}, tenantA.id);
  assert.equal(pub.total, 1);
  assert.equal(pub.ratingDistribution[5], 1);

  await reviewService.replyToReview(rev.id, 'Thank you!', ownerA.id, tenantA.id);
  await reviewService.markHelpful(rev.id, tenantA.id);
  await reviewService.reportReview(rev.id, 'Spam check', tenantA.id);

  await assert.rejects(() => reviewService.deleteReview(rev.id, tenantB.id), /Review not found/);
  await reviewService.deleteReview(rev.id, tenantA.id);
});

test('M8: Store service delegation & branch operations with cross-tenant isolation', async () => {
  const { tenantA, ownerA, tenantB } = await seedTwoShops();

  const br2 = await storeService.createStore(
    tenantA.id,
    {
      name: 'Pune Boutique',
      address: '10 MG Road',
      city: 'Pune',
      state: 'Maharashtra',
      pincode: '411001',
      phone: '9822999998',
      shop_id: 'AURELIA-PUN'
    },
    ownerA.id
  );
  assert.equal(br2.shop_id, 'AURELIA-PUN');

  const storesA = await storeService.getAllStores(tenantA.id, null, { city: 'Pune' });
  assert.equal(storesA.length, 1);

  const cross = await storeService.getStoreByShopId(tenantB.id, 'AURELIA-PUN');
  assert.equal(cross, null);

  const upd = await storeService.updateStore(tenantA.id, br2.id, { phone: '9822999999' });
  assert.equal(upd.phone, '9822999999');

  await storeService.deleteStore(tenantA.id, br2.id, ownerA.id);
});

test('M9: Admin service stats, employee management, loyalty adjustment & stock adjustment', async () => {
  const { tenantA, ownerA, branchA, tenantB } = await seedTwoShops();

  const emp = await adminService.createEmployee(
    {
      name: 'Karan Cashier',
      email: 'karan@aurelia.test',
      phone: '9833000011',
      password: 'Password@123',
      role: 'cashier',
      primaryBranchId: branchA.id,
      authorizedBranchIds: [branchA.id]
    },
    'business_owner',
    tenantA.id,
    branchA.id
  );
  assert.equal(emp.role, 'cashier');

  const prod = await prisma.product.create({
    data: {
      tenantId: tenantA.id,
      shopId: branchA.shop_id,
      name: 'Gold Bangle',
      sku: 'BNG-001',
      tagId: 'TAG-BNG-001',
      price: 75000,
      stock: 5,
      sakkjewelworld: false,
      makeForOrder: false
    }
  });

  const adj = await adminService.adjustStock(prod.id, 3, 'New stock arrival', ownerA.id, tenantA.id);
  assert.equal(adj.stock, 8);

  const stats = await adminService.getDashboardStats('all', tenantA.id);
  assert.equal(stats.totalProducts, 1);

  const statsB = await adminService.getDashboardStats('all', tenantB.id);
  assert.equal(statsB.totalProducts, 0);

  const cust = await userService.createQuickCustomer({ name: 'Ananya', phone: '9833000099' }, tenantA.id, branchA.id);
  const pts = await adminService.adjustLoyaltyPoints(cust.id, 150, 'VIP Bonus', tenantA.id);
  assert.equal(pts.loyaltyPoints, 150);
});

test('M10: Custom Order lifecycle (create -> advance receipt -> final delivery GL + Cashbook)', async () => {
  const { tenantA, ownerA, branchA, tenantB } = await seedTwoShops();
  const cust = await userService.createQuickCustomer({ name: 'Priya', phone: '9844000011' }, tenantA.id, branchA.id);

  const createRes = await runHandler(customOrderController.createCustomOrder, {
    tenantId: tenantA.id,
    branchId: branchA.id,
    user: ownerA,
    body: {
      customerId: cust.id,
      jewelryType: 'Bridal Haar',
      description: 'Custom 22K Temple Haar',
      pricingBreakdown: { totalMetalCost: 90000, totalStoneCost: 5000, makingCharges: 12000, taxAmount: 3210 }
    }
  });
  assert.equal(createRes.statusCode, 201);
  const customId = createRes.body.data.id;
  assert.equal(createRes.body.data.estimatedPrice, 110210);

  // Advance collection
  await runHandler(customOrderController.updateCustomOrderStatus, {
    tenantId: tenantA.id,
    user: ownerA,
    params: { id: customId },
    body: { status: 'In_Production', collectedAmount: 30000, paymentMethod: 'cash' }
  });

  // Final delivery settles advance + balance into accounting
  await runHandler(customOrderController.updateCustomOrderStatus, {
    tenantId: tenantA.id,
    user: ownerA,
    params: { id: customId },
    body: { status: 'Delivered', collectedAmount: 80210, paymentMethod: 'upi', gstAmount: 3210 }
  });

  const glRows = await prisma.accountingEntry.findMany({ where: { tenantId: tenantA.id, referenceId: customId } });
  const totalDebit = glRows.reduce((s, r) => s + Number(r.debit || 0), 0);
  const totalCredit = glRows.reduce((s, r) => s + Number(r.credit || 0), 0);
  assert.equal(Math.round(totalDebit), Math.round(totalCredit));

  await assert.rejects(
    () => runHandler(customOrderController.getCustomOrderById, { tenantId: tenantB.id, user: ownerA, params: { id: customId } }),
    /Custom order not found/
  );
});

test('M11: Payment order, HMAC signature verification + GL + loyalty & failed payment stock restore', async () => {
  const { tenantA, branchA, tenantB } = await seedTwoShops();
  setRazorpayMode({ enabled: true, secret: 'rzp_test_sec_123' });

  const cust = await userService.createQuickCustomer({ name: 'Neha', phone: '9855000011' }, tenantA.id, branchA.id);
  const prod = await prisma.product.create({
    data: { tenantId: tenantA.id, shopId: branchA.shop_id, name: 'Jhumka', sku: 'JHM-1', tagId: 'TAG-JHM-1', price: 40000, stock: 2 }
  });
  const ord = await prisma.order.create({
    data: {
      tenantId: tenantA.id,
      storeId: branchA.id,
      userId: cust.id,
      orderNumber: 'ONL-1001',
      grandTotal: 41200,
      taxAmount: 1200,
      paymentStatus: 'pending',
      orderStatus: 'pending',
      items: { create: [{ productId: prod.id, quantity: 1, price: 40000, total: 40000 }] }
    }
  });

  const payOrd = await paymentService.createPaymentOrder(ord.id, tenantA.id, cust.id);
  assert.ok(payOrd.razorpayOrderId);

  const sig = crypto
    .createHmac('sha256', 'rzp_test_sec_123')
    .update(`${payOrd.razorpayOrderId}|pay_test_999`)
    .digest('hex');

  const verified = await paymentService.verifyPayment(
    { razorpay_order_id: payOrd.razorpayOrderId, razorpay_payment_id: 'pay_test_999', razorpay_signature: sig },
    tenantA.id
  );
  assert.equal(verified.paymentStatus, 'completed');

  // Cross-tenant verify fails
  await assert.rejects(
    () => paymentService.verifyPayment(
      { razorpay_order_id: payOrd.razorpayOrderId, razorpay_payment_id: 'pay_test_999', razorpay_signature: sig },
      tenantB.id
    ),
    /Order not found/
  );

  // Payment failure on separate order restores stock
  const ord2 = await prisma.order.create({
    data: {
      tenantId: tenantA.id,
      storeId: branchA.id,
      userId: cust.id,
      orderNumber: 'ONL-1002',
      grandTotal: 41200,
      paymentStatus: 'pending',
      orderStatus: 'pending',
      items: { create: [{ productId: prod.id, quantity: 1, price: 40000, total: 40000 }] }
    }
  });
  const failed = await paymentService.markPaymentFailed(ord2.id, tenantA.id, cust.id);
  assert.equal(failed.paymentStatus, 'failed');
  const prodAfter = await prisma.product.findUnique({ where: { id: prod.id } });
  assert.equal(prodAfter.stock, 3);
  setRazorpayMode({ enabled: false });
});

test('M12 & M13 & M14: Customer Ledger, Vendor CRUD, Audit Trail & Tenant-Scoped Document Sequences', async () => {
  const { tenantA, ownerA, branchA, tenantB } = await seedTwoShops();

  // Customer & Ledger
  const cust = await userService.createQuickCustomer({ name: 'Sonal', phone: '9866000011' }, tenantA.id, branchA.id);
  await assert.rejects(
    () => userService.createQuickCustomer({ name: 'Dup', phone: '9866000011' }, tenantA.id, branchA.id),
    /already exists/
  );

  await customerLedgerService.recordTransactionPrisma({
    tenantId: tenantA.id,
    storeId: branchA.id,
    customerId: cust.id,
    type: 'debit',
    amount: 25000,
    transactionType: 'pos_credit',
    referenceId: 'POS-1',
    referenceModel: 'POSOrder',
    paymentMethod: 'udhar',
    performedBy: ownerA.id
  });
  await customerLedgerService.recordTransactionPrisma({
    tenantId: tenantA.id,
    storeId: branchA.id,
    customerId: cust.id,
    type: 'credit',
    amount: 10000,
    transactionType: 'payment',
    referenceId: 'RCPT-1',
    referenceModel: 'Payment',
    paymentMethod: 'cash',
    performedBy: ownerA.id
  });
  const stmtA = await customerLedgerService.getCustomerStatement(cust.id, {}, tenantA.id);
  assert.equal(stmtA.length, 2);
  const custAfter = await prisma.user.findUnique({ where: { id: cust.id } });
  assert.equal(custAfter.outstandingBalance, 15000);

  // Vendor CRUD
  const vA = await vendorService.createVendor(
    { name: 'Zaveri Bullion', companyName: 'Zaveri Pvt Ltd', phone: '9877000011', gstin: '27ZZZZZ1111Z1Z5', address: 'Zaveri Bazar' },
    'business_owner',
    tenantA.id
  );
  const vListA = await vendorService.getAllVendors({ search: 'Zaveri', page: 1, limit: 10 }, tenantA.id);
  assert.equal(vListA.total, 1);
  await assert.rejects(() => vendorService.getVendorById(vA.id, tenantB.id), /Vendor not found/);
  await vendorService.updateVendor(vA.id, { creditDays: 30 }, 'business_owner', tenantA.id);
  await vendorService.deleteVendor(vA.id, tenantA.id);

  // Audit trail
  const prod = await prisma.product.create({
    data: { tenantId: tenantA.id, shopId: branchA.shop_id, name: 'Chain', sku: 'CHN-1', tagId: 'TAG-CHN-1', price: 20000, stock: 2 }
  });
  await auditService.logStockChange({
    tenantId: tenantA.id,
    storeId: branchA.id,
    productId: prod.id,
    action: 'MANUAL_ADJUST',
    type: 'addition',
    beforeQuantity: 2,
    afterQuantity: 4,
    quantityChanged: 2,
    performedBy: ownerA.id
  });
  const prodAudits = await auditService.getProductAudits(prod.id, tenantA.id);
  assert.equal(prodAudits.length, 1);
  const globalAuditsB = await auditService.getGlobalAudits({ tenantId: tenantB.id });
  assert.equal(globalAuditsB.total, 0);

  // Hardened crypto OTP & tenant-scoped invoice number sequences
  const otp = generateOTP(6);
  assert.match(otp, /^\d{6}$/);

  await prisma.pOSOrder.create({
    data: { tenantId: tenantA.id, storeId: branchA.id, orderNumber: 'CS-INV-009', grandTotal: 1000 }
  });
  const invA = await generateInvoiceNumber(prisma, tenantA.id);
  const invB = await generateInvoiceNumber(prisma, tenantB.id);
  assert.equal(invA, 'CS-INV-010');
  assert.equal(invB, 'CS-INV-001');

  const cmA = await generateCreditMemoNumber(prisma, tenantA.id);
  const repA = await generateRepairVoucherNumber(prisma, tenantA.id);
  const imuA = await generateImitationOrderNumber(prisma, tenantA.id);
  const schA = await generateSchemeNumber(prisma, tenantA.id);
  assert.equal(cmA, 'CS-CM-001');
  assert.equal(repA, 'CS-REP-001');
  assert.equal(imuA, 'CS-IMU-001');
  assert.equal(schA, 'CS-SCH-001');
});
