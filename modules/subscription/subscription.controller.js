const subscriptionService = require('./subscription.service');
const ApiResponse = require('../../utils/ApiResponse');
const { asyncHandler } = require('../../middlewares/error.middleware');

const getPlans = asyncHandler(async (req, res) => {
  const data = await subscriptionService.getPublicPlans();
  ApiResponse.success(data, 'SAKK JEWEL ERP subscription plans fetched').send(res);
});

const getCurrent = asyncHandler(async (req, res) => {
  const data = await subscriptionService.getCurrentSubscription(req.tenantId);
  ApiResponse.success(data, 'Current subscription fetched').send(res);
});

const createCheckout = asyncHandler(async (req, res) => {
  const data = await subscriptionService.createSubscriptionCheckout(req.tenantId, req.body);
  ApiResponse.created(data, 'Subscription checkout order created').send(res);
});

const verifyPayment = asyncHandler(async (req, res) => {
  const data = await subscriptionService.verifySubscriptionPayment(req.tenantId, req.body);
  ApiResponse.success(data, 'Subscription payment verified and activated').send(res);
});

const webhook = asyncHandler(async (req, res) => {
  const signature = req.headers['x-razorpay-signature'];
  const eventId = req.headers['x-razorpay-event-id'];
  const rawPayload = req.rawBody || req.body;
  const data = await subscriptionService.handleSubscriptionWebhook(rawPayload, signature, eventId);
  ApiResponse.success(data, 'Webhook processed').send(res);
});

const cancel = asyncHandler(async (req, res) => {
  const data = await subscriptionService.cancelSubscription(req.tenantId, req.body.reason);
  ApiResponse.success(data, 'Subscription cancelled. Data retained in read-only policy window.').send(res);
});

module.exports = {
  getPlans,
  getCurrent,
  createCheckout,
  verifyPayment,
  webhook,
  cancel
};
