const crypto = require('crypto');
const prisma = require('../../config/prisma');
const { withPlatformContext } = require('../../config/tenantPrisma');
const ApiError = require('../../utils/ApiError');
const { createRazorpayOrder, verifyWebhookSignature } = require('../../config/razorpay');
const { SUBSCRIPTION_STATUS } = require('../../utils/constants');

const BILLING_CYCLE_MONTHS = {
  monthly: 1,
  quarterly: 3,
  half_yearly: 6,
  annual: 12
};

const getCycleBasePrice = (plan, billingCycle) => {
  switch (billingCycle) {
    case 'quarterly':
      return Number(plan.quarterlyPrice);
    case 'half_yearly':
      return Number(plan.halfYearlyPrice);
    case 'annual':
      return Number(plan.annualPrice);
    case 'monthly':
    default:
      return Number(plan.monthlyPrice);
  }
};

const getPublicPlans = async () => {
  const [plans, modules] = await Promise.all([
    prisma.subscriptionPlan.findMany({
      where: { isActive: true },
      orderBy: { sortOrder: 'asc' }
    }),
    prisma.featureModule.findMany({
      where: { isActive: true },
      orderBy: { category: 'asc' }
    })
  ]);
  return { plans, modules };
};

const getCurrentSubscription = async (tenantId) => {
  const [subscription, branchCount, userCount, productCount, invoices] = await Promise.all([
    prisma.subscription.findUnique({
      where: { tenantId },
      include: { plan: true }
    }),
    prisma.store.count({ where: { tenantId, status: { not: 'closed' } } }),
    prisma.tenantMembership.count({ where: { tenantId, isActive: true, terminatedAt: null } }),
    prisma.product.count({ where: { tenantId, deletedAt: null } }),
    prisma.subscriptionInvoice.findMany({
      where: { tenantId },
      include: { plan: true, payments: true },
      orderBy: { issuedAt: 'desc' },
      take: 25
    })
  ]);

  if (!subscription) {
    throw ApiError.notFound('Subscription not found for tenant');
  }

  return {
    subscription,
    usage: {
      branches: {
        used: branchCount,
        limit: subscription.plan.maxBranches === -1 ? 'Unlimited' : subscription.plan.maxBranches + subscription.extraBranches
      },
      users: {
        used: userCount,
        limit: subscription.plan.maxUsers === -1 ? 'Unlimited' : subscription.plan.maxUsers + subscription.extraUsers
      },
      products: {
        used: productCount,
        limit: subscription.plan.maxProducts === -1 ? 'Unlimited' : subscription.plan.maxProducts
      }
    },
    invoices
  };
};

const createSubscriptionCheckout = async (tenantId, payload) => {
  const {
    planCode,
    planId,
    billingCycle = 'monthly',
    extraBranches = 0,
    extraUsers = 0,
    couponCode
  } = payload;

  const requestedPlanRef = planCode || planId;

  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  if (!tenant) throw ApiError.notFound('Tenant not found');

  const subscription = await prisma.subscription.findUnique({
    where: { tenantId },
    include: { plan: true }
  });
  if (!subscription) throw ApiError.notFound('Tenant subscription record missing');

  const plan = requestedPlanRef
    ? await prisma.subscriptionPlan.findFirst({
        where: { OR: [{ code: requestedPlanRef }, { id: requestedPlanRef }], isActive: true }
      })
    : subscription.plan;

  if (!plan) throw ApiError.badRequest('Selected subscription plan not found');

  const cycleMonths = BILLING_CYCLE_MONTHS[billingCycle] || 1;
  const basePrice = getCycleBasePrice(plan, billingCycle);
  const addOnBranchCost = Number(extraBranches || 0) * Number(plan.extraBranchPrice || 0) * cycleMonths;
  const addOnUserCost = Number(extraUsers || 0) * Number(plan.extraUserPrice || 0) * cycleMonths;
  const subtotal = Number((basePrice + addOnBranchCost + addOnUserCost).toFixed(2));

  let discountAmount = 0;
  let appliedCoupon = null;
  if (couponCode) {
    const coupon = await prisma.platformCoupon.findFirst({
      where: {
        code: String(couponCode).trim().toUpperCase(),
        isActive: true,
        validFrom: { lte: new Date() },
        validUntil: { gte: new Date() }
      }
    });
    if (!coupon) throw ApiError.badRequest('Invalid or expired platform coupon');
    if (coupon.usageLimit && coupon.usageCount >= coupon.usageLimit) {
      throw ApiError.badRequest('Coupon usage limit reached');
    }
    discountAmount =
      coupon.discountType === 'percentage'
        ? (subtotal * Number(coupon.discountValue)) / 100
        : Number(coupon.discountValue);
    if (coupon.maxDiscount && discountAmount > Number(coupon.maxDiscount)) {
      discountAmount = Number(coupon.maxDiscount);
    }
    discountAmount = Number(Math.min(subtotal, discountAmount).toFixed(2));
    appliedCoupon = coupon;
  }

  const taxableAmount = Math.max(0, subtotal - discountAmount);
  const gstRate = 18;
  const gstAmount = Number(((taxableAmount * gstRate) / 100).toFixed(2));
  const totalAmount = Number((taxableAmount + gstAmount).toFixed(2));

  const periodStart = new Date();
  const periodEnd = new Date(periodStart);
  periodEnd.setMonth(periodEnd.getMonth() + cycleMonths);

  const uniqueSuffix = crypto.randomBytes(3).toString('hex').toUpperCase();
  const invoiceNumber = `SJ-SUB-${new Date().getFullYear()}-${String(Date.now()).slice(-6)}-${uniqueSuffix}`;

  const hasRazorpayKeys = Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET);
  const isSandbox =
    process.env.IS_SANDBOX === 'true' ||
    (!hasRazorpayKeys && process.env.NODE_ENV !== 'production');

  let rzOrder;
  if (hasRazorpayKeys) {
    rzOrder = await createRazorpayOrder(totalAmount, 'INR', invoiceNumber, {
      tenantId,
      planId: plan.id,
      billingCycle,
      invoiceNumber
    });
  } else if (isSandbox) {
    rzOrder = {
      id: `order_sandbox_${Date.now()}`,
      amount: Math.round(totalAmount * 100),
      currency: 'INR',
      receipt: invoiceNumber,
      sandboxMode: true
    };
  } else {
    throw ApiError.internal('Payment gateway credentials are not configured');
  }

  const result = await prisma.$transaction(async (tx) => {
    const invoice = await tx.subscriptionInvoice.create({
      data: {
        invoiceNumber,
        tenantId,
        subscriptionId: subscription.id,
        planId: plan.id,
        billingCycle,
        subtotal,
        discountAmount,
        gstRate,
        gstAmount,
        totalAmount,
        status: 'pending',
        billingPeriodStart: periodStart,
        billingPeriodEnd: periodEnd,
        snapshot: {
          platformName: 'SAKK JEWEL ERP',
          tenantBusinessName: tenant.businessName,
          tenantGstin: tenant.gstin,
          planName: plan.name,
          planCode: plan.code,
          extraBranches: Number(extraBranches || 0),
          extraUsers: Number(extraUsers || 0),
          couponCode: appliedCoupon?.code || null
        }
      }
    });

    const payment = await tx.subscriptionPayment.create({
      data: {
        tenantId,
        subscriptionInvoiceId: invoice.id,
        amount: totalAmount,
        currency: 'INR',
        gateway: 'razorpay',
        razorpayOrderId: rzOrder.id,
        status: 'pending',
        metadata: {
          planId: plan.id,
          billingCycle,
          extraBranches: Number(extraBranches || 0),
          extraUsers: Number(extraUsers || 0),
          couponId: appliedCoupon?.id || null
        }
      }
    });

    return { invoice, payment };
  });

  return {
    invoice: result.invoice,
    payment: result.payment,
    razorpayOrder: rzOrder,
    razorpayOrderId: rzOrder.id,
    amount: rzOrder.amount,
    currency: rzOrder.currency || 'INR',
    sandboxMode: Boolean(rzOrder.sandboxMode),
    razorpayKeyId: process.env.RAZORPAY_KEY_ID || null
  };
};

const applyPaidSubscriptionInvoice = async (tx, paymentRecord, razorpayPaymentId, razorpaySignature = null) => {
  const invoice = await tx.subscriptionInvoice.findUnique({
    where: { id: paymentRecord.subscriptionInvoiceId },
    include: { plan: true }
  });
  if (!invoice) throw ApiError.notFound('Subscription invoice not found');

  if (invoice.status === 'paid') {
    return { invoice, alreadyProcessed: true };
  }

  const meta = paymentRecord.metadata || {};

  await tx.subscriptionPayment.update({
    where: { id: paymentRecord.id },
    data: {
      razorpayPaymentId,
      razorpaySignature,
      status: 'captured',
      paidAt: new Date()
    }
  });

  const updatedInvoice = await tx.subscriptionInvoice.update({
    where: { id: invoice.id },
    data: { status: 'paid', paidAt: new Date() }
  });

  if (meta.couponId) {
    await tx.platformCoupon.update({
      where: { id: meta.couponId },
      data: { usageCount: { increment: 1 } }
    }).catch(() => {});
  }

  await tx.subscription.update({
    where: { id: invoice.subscriptionId },
    data: {
      planId: invoice.planId,
      billingCycle: invoice.billingCycle,
      status: SUBSCRIPTION_STATUS.ACTIVE,
      currentPeriodStart: invoice.billingPeriodStart,
      currentPeriodEnd: invoice.billingPeriodEnd,
      graceEndsAt: null,
      cancelledAt: null,
      extraBranches: Number(meta.extraBranches || 0),
      extraUsers: Number(meta.extraUsers || 0)
    }
  });

  await tx.tenant.update({
    where: { id: invoice.tenantId },
    data: { status: 'active' }
  });

  return { invoice: updatedInvoice, alreadyProcessed: false };
};

const verifySubscriptionPayment = async (tenantId, payload) => {
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = payload;
  if (!razorpay_order_id || !razorpay_payment_id) {
    throw ApiError.badRequest('Razorpay order_id and payment_id are required');
  }

  const hasSecret = Boolean(process.env.RAZORPAY_KEY_SECRET);
  const allowSandboxBypass =
    process.env.IS_SANDBOX === 'true' ||
    (!hasSecret && process.env.NODE_ENV !== 'production');
  const isSandboxOrder = allowSandboxBypass && String(razorpay_order_id).startsWith('order_sandbox_');

  if (!isSandboxOrder) {
    if (!razorpay_signature) {
      throw ApiError.badRequest('Razorpay signature is required');
    }
    const secret = process.env.RAZORPAY_KEY_SECRET;
    if (!secret) throw ApiError.internal('RAZORPAY_KEY_SECRET is not configured');

    const expected = crypto
      .createHmac('sha256', secret)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest('hex');

    if (expected !== razorpay_signature) {
      throw ApiError.badRequest('Invalid Razorpay subscription payment signature');
    }
  }

  const existingByPaymentId = await prisma.subscriptionPayment.findUnique({
    where: { razorpayPaymentId: razorpay_payment_id }
  });
  if (existingByPaymentId && existingByPaymentId.status === 'captured') {
    return { verified: true, idempotent: true };
  }

  const payment = await prisma.subscriptionPayment.findFirst({
    where: { razorpayOrderId: razorpay_order_id, tenantId }
  });
  if (!payment) {
    throw ApiError.notFound('Subscription payment record not found for your tenant');
  }

  return await prisma.$transaction(async (tx) => {
    const res = await applyPaidSubscriptionInvoice(tx, payment, razorpay_payment_id, razorpay_signature);
    return { verified: true, ...res };
  });
};

const handleSubscriptionWebhook = async (rawBody, signature, eventIdHeader) => {
  const isValid = verifyWebhookSignature(rawBody, signature);
  if (!isValid) throw ApiError.badRequest('Invalid Razorpay webhook signature');

  const payload = typeof rawBody === 'string' ? JSON.parse(rawBody) : JSON.parse(rawBody.toString('utf8'));
  const eventId = eventIdHeader || payload?.payload?.payment?.entity?.id || payload?.created_at?.toString();

  if (eventId) {
    const duplicate = await prisma.subscriptionPayment.findUnique({
      where: { webhookEventId: String(eventId) }
    });
    if (duplicate) return { processed: false, duplicate: true };
  }

  const event = payload.event;
  const runPlatformTx = typeof prisma.$executeRaw === 'function' ? withPlatformContext : (fn) => prisma.$transaction(fn);

  if (event === 'payment.captured') {
    const entity = payload.payload.payment.entity;
    await runPlatformTx(async (tx) => {
      const payment = await tx.subscriptionPayment.findUnique({
        where: { razorpayOrderId: entity.order_id }
      });
      if (payment) {
        if (eventId) {
          await tx.subscriptionPayment.update({
            where: { id: payment.id },
            data: { webhookEventId: String(eventId) }
          });
        }
        await applyPaidSubscriptionInvoice(tx, payment, entity.id, null);
      }
    });
  } else if (event === 'payment.failed') {
    const entity = payload.payload.payment.entity;
    await runPlatformTx(async (tx) => {
      await tx.subscriptionPayment.updateMany({
        where: { razorpayOrderId: entity.order_id, status: 'pending' },
        data: { status: 'failed', notes: entity.error_description || 'Payment failed' }
      });
    });
  }

  return { processed: true, event };
};

const cancelSubscription = async (tenantId, reason = '') => {
  const sub = await prisma.subscription.findUnique({ where: { tenantId } });
  if (!sub) throw ApiError.notFound('Subscription not found');

  const retentionEndsAt = new Date(sub.currentPeriodEnd);
  retentionEndsAt.setDate(retentionEndsAt.getDate() + 90); // 90-day read-only data retention

  await prisma.$transaction(async (tx) => {
    await tx.subscription.update({
      where: { id: sub.id },
      data: {
        autoRenew: false,
        status: SUBSCRIPTION_STATUS.CANCELLED,
        cancelledAt: new Date(),
        metadata: { ...(sub.metadata || {}), cancellationReason: reason }
      }
    });
    await tx.tenant.update({
      where: { id: tenantId },
      data: { retentionEndsAt }
    });
  });

  return {
    cancelled: true,
    accessUntil: sub.currentPeriodEnd,
    retentionEndsAt
  };
};

module.exports = {
  getPublicPlans,
  getCurrentSubscription,
  createSubscriptionCheckout,
  verifySubscriptionPayment,
  handleSubscriptionWebhook,
  cancelSubscription
};
