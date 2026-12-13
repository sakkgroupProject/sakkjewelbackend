const { generateOTP } = require('./hash');
const { cacheHelper } = require('../config');
const { CACHE_KEYS, CACHE_TTL } = require('./constants');
const logger = require('./logger');
const ApiError = require('./ApiError');

const SMS_TEMPLATE_IDS = {
  login: '1077335120021098038',
  reset_password: '1077367200020363807',
  credit_memo_redemption: '1077251020006541404',
  scheme_closure: '1077512160006563219',
  scheme_management_auth: '1077512160006563219'
};

const MAX_OTP_ATTEMPTS = 5;

/**
 * Send real SMS via Wappie SMS Gateway
 * @param {string} phone - 10-digit mobile number
 * @param {string} message - Message body
 * @param {string} templateId - DLT template id
 */
const sendSMS = async (phone, message, templateId) => {
  const cleanPhone = String(phone || '').replace(/\D/g, '').slice(-10);
  if (cleanPhone.length !== 10) {
    logger.warn('[SMS] Invalid 10-digit phone number');
    return false;
  }

  const accessToken = process.env.WAPPIE_ACCESS_TOKEN;
  if (!accessToken) {
    logger.error('[SMS] WAPPIE_ACCESS_TOKEN is not configured');
    return false;
  }

  const params = new URLSearchParams({
    access_token: accessToken,
    to: cleanPhone,
    country_code: '+91',
    sender: process.env.WAPPIE_SENDER_ID || 'CRBNSM',
    service: process.env.WAPPIE_SERVICE || 'SI',
    message,
    template_id: templateId
  });

  try {
    const response = await fetch(`https://apis.wappie.shop/v1/sms/messages?${params.toString()}`, { method: 'GET' });
    if (!response.ok) {
      logger.error(`[SMS] Wappie API rejected the request with status ${response.status}`);
      return false;
    }
    logger.info('[SMS] Request accepted by Wappie gateway');
    return true;
  } catch (smsError) {
    logger.error(`[SMS] Wappie request failed: ${smsError.message}`);
    return false;
  }
};

/**
 * Generate and store single-use expiring OTP with retry tracking
 */
const generateAndStoreOTP = async (key, expiration = CACHE_TTL.OTP, purpose = 'login', targetPhone = null, options = {}) => {
  const otpKey = `${CACHE_KEYS.OTP}${key}`;
  const attemptsKey = `${CACHE_KEYS.OTP}attempts:${key}`;
  const brandName = options.brandName || 'SAKK JEWEL ERP';

  try {
    const otp = generateOTP(6);

    await cacheHelper.set(otpKey, otp, expiration);
    await cacheHelper.set(attemptsKey, 0, expiration);

    const candidatePhone = targetPhone || key;
    const cleanPhone = String(candidatePhone || '').replace(/\D/g, '').slice(-10);

    if (cleanPhone.length === 10) {
      if (key !== cleanPhone) {
        await cacheHelper.set(`${CACHE_KEYS.OTP}${cleanPhone}`, otp, expiration);
        await cacheHelper.set(`${CACHE_KEYS.OTP}attempts:${cleanPhone}`, 0, expiration);
      }

      const minutes = Math.floor(expiration / 60);
      let messageTemplate = '';
      if (purpose === 'reset_password') {
        messageTemplate = `The OTP to reset your ${brandName} account password is ${otp}. Do not share this code with anyone.`;
      } else if (purpose === 'credit_memo_redemption') {
        messageTemplate = `${otp} is your one-time verification code to authorize redemption of your Credit Memo at ${brandName}. Valid for ${minutes} mins.`;
      } else if (purpose === 'scheme_closure' || purpose === 'scheme_management_auth') {
        messageTemplate = `${otp} is your verification code to authorise closure/redemption of Savings Scheme at ${brandName}. Valid for ${minutes} mins.`;
      } else {
        messageTemplate = `${otp} is your OTP to log in to your ${brandName} account. Valid for ${minutes} mins. Do not share it with anyone.`;
      }

      if (process.env.IS_SANDBOX === 'true' || process.env.NODE_ENV !== 'production') {
        logger.info(`[SANDBOX OTP] ${otp} for ${cleanPhone} (purpose: ${purpose})`);
      } else {
        const templateId = SMS_TEMPLATE_IDS[purpose] || SMS_TEMPLATE_IDS.login;
        const sent = await sendSMS(cleanPhone, messageTemplate, templateId);
        if (!sent) {
          await cacheHelper.del(otpKey).catch(() => {});
          await cacheHelper.del(attemptsKey).catch(() => {});
          if (key !== cleanPhone) {
            await cacheHelper.del(`${CACHE_KEYS.OTP}${cleanPhone}`).catch(() => {});
            await cacheHelper.del(`${CACHE_KEYS.OTP}attempts:${cleanPhone}`).catch(() => {});
          }
          throw ApiError.internal('Failed to send OTP SMS. Please try again.');
        }
      }
    }

    return otp;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    logger.error(`Error generating/storing OTP: ${error.message}`, error);
    throw ApiError.internal(`Failed to generate OTP: ${error.message}`);
  }
};

/**
 * Verify OTP with retry limits and single-use invalidation
 */
const verifyOTP = async (key, otp, deleteAfterVerify = true) => {
  try {
    const cleanPhone = String(key || '').replace(/\D/g, '').slice(-10);
    const otpKey = `${CACHE_KEYS.OTP}${key}`;
    const attemptsKey = `${CACHE_KEYS.OTP}attempts:${key}`;

    let storedOTP = await cacheHelper.get(otpKey);
    let activeAttemptsKey = attemptsKey;
    let activeOtpKey = otpKey;

    if (!storedOTP && cleanPhone && cleanPhone !== key) {
      activeOtpKey = `${CACHE_KEYS.OTP}${cleanPhone}`;
      activeAttemptsKey = `${CACHE_KEYS.OTP}attempts:${cleanPhone}`;
      storedOTP = await cacheHelper.get(activeOtpKey);
    }

    if (!storedOTP) {
      throw ApiError.badRequest('OTP expired or not requested');
    }

    const attempts = parseInt(await cacheHelper.get(activeAttemptsKey), 10) || 0;
    if (attempts >= MAX_OTP_ATTEMPTS) {
      await cacheHelper.del(activeOtpKey).catch(() => {});
      await cacheHelper.del(activeAttemptsKey).catch(() => {});
      throw ApiError.tooManyRequests('Too many invalid OTP attempts. Please request a new OTP.');
    }

    const isSandboxMaster =
      (process.env.IS_SANDBOX === 'true' && process.env.ALLOW_MASTER_TEST_OTP === 'true') &&
      (String(otp).trim() === '123456' || String(otp).trim() === '000000');

    if (!isSandboxMaster && String(storedOTP).trim() !== String(otp).trim()) {
      await cacheHelper.set(activeAttemptsKey, attempts + 1, CACHE_TTL.OTP);
      throw ApiError.badRequest('Invalid OTP');
    }

    if (deleteAfterVerify) {
      await cacheHelper.del(otpKey).catch(() => {});
      await cacheHelper.del(attemptsKey).catch(() => {});
      if (cleanPhone && cleanPhone !== key) {
        await cacheHelper.del(`${CACHE_KEYS.OTP}${cleanPhone}`).catch(() => {});
        await cacheHelper.del(`${CACHE_KEYS.OTP}attempts:${cleanPhone}`).catch(() => {});
      }
    }

    return true;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    logger.error(`Error verifying OTP for ${key}: ${error.message}`, error);
    throw ApiError.internal('Failed to verify OTP');
  }
};

module.exports = {
  generateAndStoreOTP,
  verifyOTP
};
