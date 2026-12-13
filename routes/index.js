const express = require('express');
const router = express.Router();

const authRoutes = require('../modules/auth/auth.routes');
const userRoutes = require('../modules/user/user.routes');
const productRoutes = require('../modules/product/product.routes');
const orderRoutes = require('../modules/order/order.routes');
const paymentRoutes = require('../modules/payment/payment.routes');
const bannerRoutes = require('../modules/banner/banner.routes');
const categoryRoutes = require('../modules/category/category.routes');
const reviewRoutes = require('../modules/review/review.routes');
const adminRoutes = require('../modules/admin/admin.routes');
const invoiceRoutes = require('../modules/invoice/invoice.routes');
const contactRoutes = require('../modules/contact/contact.routes');
const storeRoutes = require('../modules/store/store.routes');
const goldRateRoutes = require('../modules/gold-rate/gold-rate.routes');
const diamondRateRoutes = require('../modules/diamond-rate/diamondRate.routes');
const posOrderRoutes = require('../modules/pos-order/pos-order.routes');
const couponRoutes = require('../modules/coupon/coupon.routes');
const vendorPurchaseRoutes = require('../modules/vendor-purchase/vendor-purchase.routes');
const creditMemoRoutes = require('../modules/credit-memo/creditMemo.routes');
const customOrderRoutes = require('../modules/order/customOrder.routes');
const repairRoutes = require('../modules/repair/repair.routes');
const imitationSaleRoutes = require('../modules/imitation-sale/imitation-sale.routes');
const goldBarSaleRoutes = require('../modules/gold-bar-sale/gold-bar-sale.routes');
const tenantRoutes = require('../modules/tenant/tenant.routes');
const branchRoutes = require('../modules/branch/branch.routes');
const subscriptionRoutes = require('../modules/subscription/subscription.routes');
const platformRoutes = require('../modules/platform/platform.routes');
const manufacturingRoutes = require('../modules/manufacturing/manufacturing.routes');
const { handleWebhook } = require('../modules/payment/razorpay.webhook');
// Webhook endpoint (before JSON parsing middleware)
router.post('/webhooks/razorpay', express.raw({ type: 'application/json' }), handleWebhook);

// Mount routes
router.use('/platform', platformRoutes);
router.use('/tenants', tenantRoutes);
router.use('/branches', branchRoutes);
router.use('/subscriptions', subscriptionRoutes);
router.use('/auth', authRoutes);
router.use('/users', userRoutes);
router.use('/products', productRoutes);
router.use('/orders', orderRoutes);
router.use('/custom-orders', customOrderRoutes);
router.use('/payments', paymentRoutes);
router.use('/invoice', invoiceRoutes);
router.use('/invoices', invoiceRoutes);
router.use('/banners', bannerRoutes);
router.use('/categories', categoryRoutes);
router.use('/admin', adminRoutes);
router.use('/contacts', contactRoutes);
router.use('/stores', storeRoutes);
router.use('/gold-rates', goldRateRoutes);
router.use('/diamond-rates', diamondRateRoutes);
router.use('/pos-orders', posOrderRoutes);
router.use('/credit-memos', creditMemoRoutes);
router.use('/coupons', couponRoutes);
router.use('/reviews', reviewRoutes);
router.use('/procurement', vendorPurchaseRoutes);
router.use('/audit', require('../modules/audit/audit.routes'));
router.use('/accounting', require('../modules/accounting/accounting.routes'));
router.use('/schemes', require('../modules/scheme/scheme.routes'));
router.use('/scheme', require('../modules/scheme/scheme.routes'));
router.use('/reports', require('../modules/reports/reports.routes'));
router.use('/repairs', repairRoutes);
router.use('/imitation-sales', imitationSaleRoutes);
router.use('/gold-bar-sales', goldBarSaleRoutes);
router.use('/manufacturing', manufacturingRoutes);

// API info
router.get('/', (req, res) => {
  res.json({
    success: true,
    message: 'jewellery E-Commerce API',
    version: process.env.API_VERSION || 'v1',
    endpoints: {
      auth: '/auth',
      users: '/users',
      products: '/products',
      orders: '/orders',
      payments: '/payments',
      banners: '/banners',
      categories: '/categories',
      admin: '/admin'
    }
  });
});

module.exports = router;