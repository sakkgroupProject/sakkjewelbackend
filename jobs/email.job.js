const Queue = require('bull');
const nodemailer = require('nodemailer');
const logger = require('../utils/logger');

let emailQueue = null;
if (process.env.NODE_ENV !== 'test' && process.env.DISABLE_QUEUES !== 'true') {
  emailQueue = new Queue('email-queue', {
    redis: {
      host: process.env.REDIS_HOST || 'localhost',
      port: Number(process.env.REDIS_PORT || 6379),
      password: process.env.REDIS_PASSWORD || undefined,
      maxRetriesPerRequest: 3
    }
  });

  // Suppress uncaught redis connection crashes
  emailQueue.on('error', (err) => {
    logger.warn(`Bull email queue connection notice: ${err.message}`);
  });
}

const customerTransporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST || '',
  port: Number(process.env.SMTP_PORT || 465),
  secure: true, // Use true for 465, false for other ports
  auth: {
    user: process.env.SMTP_USER_CUSTOMER || '',
    pass: process.env.SMTP_PASS_CUSTOMER || ''
  }
});

const opsTransporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST || '',
  port: Number(process.env.SMTP_PORT || 465),
  secure: true,
  auth: {
    user: process.env.SMTP_USER_OPS || '',
    pass: process.env.SMTP_PASS_OPS || ''
  }
});

const sendDirectEmail = async (emailData) => {
  const { to, cc, subject, text, html, emailType, attachments, senderName } = emailData;

  let transporter;
  let fromAddress;
  let finalCc = cc ? cc : '';

  if (emailType === 'ops') {
    transporter = opsTransporter;
    fromAddress = process.env.SMTP_USER_OPS || process.env.SMTP_FROM || '';
    const opsUniversalCc = process.env.OPS_AUDIT_CC || '';
    if (opsUniversalCc) {
      finalCc = finalCc ? `${finalCc}, ${opsUniversalCc}` : opsUniversalCc;
    }
  } else {
    transporter = customerTransporter;
    fromAddress = process.env.SMTP_USER_CUSTOMER || process.env.SMTP_FROM || '';
  }

  if (!process.env.SMTP_HOST || !fromAddress) {
    logger.warn(`[${emailType || 'customer'}] SMTP not configured; skipped email to ${to}`);
    return { success: false, skipped: true };
  }

  // Deduplicate CC addresses
  if (finalCc) {
    const ccSet = new Set(finalCc.split(',').map(e => e.trim()).filter(e => e));
    finalCc = Array.from(ccSet).join(', ');
  }

  const mailOptions = {
    from: `"${senderName || 'SAKK JEWEL ERP'}" <${fromAddress}>`,
    to,
    ...(finalCc ? { cc: finalCc } : {}),
    subject,
    text,
    html
  };

  if (attachments) {
    mailOptions.attachments = attachments;
  }

  await transporter.sendMail(mailOptions);
  logger.info(`[${emailType || 'customer'}] Email sent directly to ${to}`);
  return { success: true };
};

if (emailQueue) {
  emailQueue.process(async (job) => {
    return await sendDirectEmail(job.data);
  });
}

const sendEmail = async (emailData) => {
  if (emailQueue) {
    try {
      await emailQueue.add(emailData, {
        attempts: 3,
        backoff: { type: 'exponential', delay: 2000 },
        removeOnComplete: true
      });
      return;
    } catch (queueErr) {
      logger.warn(`Email queue add failed (${queueErr.message}), sending directly...`);
    }
  }
  await sendDirectEmail(emailData);
};

module.exports = { emailQueue, sendEmail, sendDirectEmail };
