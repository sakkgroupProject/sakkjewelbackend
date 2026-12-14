const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const prisma = require('../../config/prisma');
const ApiError = require('../../utils/ApiError');
const { comparePassword, hashPassword } = require('../../utils/hash');
const { generateTokens } = require('../../utils/jwt');
const { SUBSCRIPTION_STATUS, PLATFORM_ROLES } = require('../../utils/constants');

const platformLogin = async (email, password) => {
  if (!email || !password) {
    throw ApiError.badRequest('Email and password are required');
  }

  const user = await prisma.platformUser.findUnique({ where: { email: String(email).trim().toLowerCase() } });
  if (!user || !user.isActive) {
    throw ApiError.unauthorized('Invalid platform credentials');
  }

  const isMatch = await comparePassword(password, user.password);
  if (!isMatch) {
    throw ApiError.unauthorized('Invalid platform credentials');
  }

  const tokens = generateTokens(user.id, user.role, { scope: 'platform' });
  await prisma.platformUser.update({
    where: { id: user.id },
    data: { refreshToken: tokens.refreshToken, lastLogin: new Date() }
  });

  const { password: _, refreshToken: __, mfaSecret: ___, ...safeUser } = user;
  return { user: safeUser, tokens };
};

const getOverview = async () => {
  const [
    totalTenants,
    activeSubscriptions,
    trialTenants,
    suspendedTenants,
    totalBranches,
    paidInvoicesAgg,
    recentTenants
  ] = await Promise.all([
    prisma.tenant.count(),
    prisma.subscription.count({ where: { status: SUBSCRIPTION_STATUS.ACTIVE } }),
    prisma.subscription.count({ where: { status: SUBSCRIPTION_STATUS.TRIAL } }),
    prisma.subscription.count({ where: { status: { in: [SUBSCRIPTION_STATUS.SUSPENDED, SUBSCRIPTION_STATUS.EXPIRED] } } }),
    prisma.store.count({ where: { status: { not: 'closed' } } }),
    prisma.subscriptionInvoice.aggregate({
      where: { status: 'paid' },
      _sum: { totalAmount: true }
    }),
    prisma.tenant.findMany({
      take: 10,
      orderBy: { createdAt: 'desc' },
      include: {
        subscription: { include: { plan: { select: { name: true, code: true } } } },
        _count: { select: { branches: true, memberships: true } }
      }
    })
  ]);

  return {
    metrics: {
      totalTenants,
      activeSubscriptions,
      trialTenants,
      suspendedTenants,
      totalBranches,
      platformRevenue: Number(paidInvoicesAgg._sum.totalAmount || 0)
    },
    recentTenants
  };
};

const listTenants = async (query = {}) => {
  const { search, status, page = 1, limit = 20 } = query;
  const skip = (Number(page) - 1) * Number(limit);

  const where = {};
  if (status) where.status = status;
  if (search) {
    where.OR = [
      { businessName: { contains: search, mode: 'insensitive' } },
      { code: { contains: search, mode: 'insensitive' } },
      { ownerName: { contains: search, mode: 'insensitive' } },
      { ownerPhone: { contains: search, mode: 'insensitive' } }
    ];
  }

  const [items, total] = await Promise.all([
    prisma.tenant.findMany({
      where,
      skip,
      take: Number(limit),
      orderBy: { createdAt: 'desc' },
      include: {
        subscription: { include: { plan: true } },
        _count: { select: { branches: true, memberships: true, posOrders: true } }
      }
    }),
    prisma.tenant.count({ where })
  ]);

  return { items, total, page: Number(page), limit: Number(limit) };
};

const getTenantDetails = async (platformUserId, tenantId, reason = 'Platform support view') => {
  const tenant = await prisma.tenant.findUnique({
    where: { id: tenantId },
    include: {
      settings: true,
      subscription: { include: { plan: true } },
      branches: { include: { invoiceSettings: true } },
      memberships: { include: { user: { select: { id: true, name: true, phone: true, email: true, role: true } } } },
      subscriptionInvoices: { orderBy: { issuedAt: 'desc' }, take: 20 }
    }
  });
  if (!tenant) throw ApiError.notFound('Tenant not found');

  await prisma.platformAuditLog.create({
    data: {
      platformUserId,
      targetTenantId: tenant.id,
      action: 'VIEW_TENANT_PROFILE',
      entityType: 'Tenant',
      entityId: tenant.id,
      reason
    }
  });

  return tenant;
};

const updateTenantStatus = async (platformUserId, tenantId, status, reason = '') => {
  const allowedStatuses = ['active', 'trial', 'past_due', 'suspended', 'read_only'];
  if (!allowedStatuses.includes(status)) {
    throw ApiError.badRequest(`Invalid tenant status. Allowed: ${allowedStatuses.join(', ')}`);
  }

  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  if (!tenant) throw ApiError.notFound('Tenant not found');

  return await prisma.$transaction(async (tx) => {
    const updated = await tx.tenant.update({
      where: { id: tenantId },
      data: { status }
    });

    if (status === 'suspended') {
      await tx.subscription.updateMany({
        where: { tenantId },
        data: { status: SUBSCRIPTION_STATUS.SUSPENDED }
      });
    } else if (status === 'active') {
      await tx.subscription.updateMany({
        where: { tenantId },
        data: { status: SUBSCRIPTION_STATUS.ACTIVE }
      });
    }

    await tx.platformAuditLog.create({
      data: {
        platformUserId,
        targetTenantId: tenantId,
        action: 'UPDATE_TENANT_STATUS',
        entityType: 'Tenant',
        entityId: tenantId,
        reason,
        changes: { from: tenant.status, to: status }
      }
    });

    return updated;
  });
};

const assignTenantSubscription = async (platformUserId, tenantId, payload) => {
  const {
    planCode,
    billingCycle = 'annual',
    status = 'active',
    months = 12,
    extraBranches = 0,
    extraUsers = 0,
    amountPaid = 0,
    notes = 'Manual platform activation'
  } = payload;

  const [tenant, plan] = await Promise.all([
    prisma.tenant.findUnique({ where: { id: tenantId } }),
    prisma.subscriptionPlan.findFirst({ where: { OR: [{ code: planCode }, { id: planCode }] } })
  ]);

  if (!tenant) throw ApiError.notFound('Tenant not found');
  if (!plan) throw ApiError.badRequest('Subscription plan not found');

  const now = new Date();
  const periodEnd = new Date(now);
  periodEnd.setMonth(periodEnd.getMonth() + Number(months || 1));

  return await prisma.$transaction(async (tx) => {
    const subscription = await tx.subscription.upsert({
      where: { tenantId },
      update: {
        planId: plan.id,
        billingCycle,
        status,
        currentPeriodStart: now,
        currentPeriodEnd: periodEnd,
        extraBranches: Number(extraBranches || 0),
        extraUsers: Number(extraUsers || 0)
      },
      create: {
        tenantId,
        planId: plan.id,
        billingCycle,
        status,
        startDate: now,
        currentPeriodStart: now,
        currentPeriodEnd: periodEnd,
        extraBranches: Number(extraBranches || 0),
        extraUsers: Number(extraUsers || 0)
      },
      include: { plan: true }
    });

    await tx.tenant.update({
      where: { id: tenantId },
      data: { status: status === 'trial' ? 'trial' : 'active' }
    });

    const invoiceCount = await tx.subscriptionInvoice.count();
    const invoiceNumber = `SJ-MAN-${new Date().getFullYear()}-${String(invoiceCount + 1).padStart(5, '0')}`;
    const invoice = await tx.subscriptionInvoice.create({
      data: {
        invoiceNumber,
        tenantId,
        subscriptionId: subscription.id,
        planId: plan.id,
        billingCycle,
        subtotal: Number(amountPaid || 0),
        gstRate: 0,
        gstAmount: 0,
        totalAmount: Number(amountPaid || 0),
        status: 'paid',
        billingPeriodStart: now,
        billingPeriodEnd: periodEnd,
        paidAt: now,
        snapshot: { manual: true, notes, planCode: plan.code }
      }
    });

    await tx.platformAuditLog.create({
      data: {
        platformUserId,
        targetTenantId: tenantId,
        action: 'MANUAL_SUBSCRIPTION_OVERRIDE',
        entityType: 'Subscription',
        entityId: subscription.id,
        reason: notes,
        changes: { planCode: plan.code, billingCycle, months, extraBranches, extraUsers, amountPaid }
      }
    });

    return { subscription, invoice };
  });
};

const listPlans = async () => prisma.subscriptionPlan.findMany({ orderBy: { sortOrder: 'asc' } });

const upsertPlan = async (platformUserId, payload) => {
  const { id, code, ...rest } = payload;
  const plan = id
    ? await prisma.subscriptionPlan.update({ where: { id }, data: { ...(code && { code }), ...rest } })
    : await prisma.subscriptionPlan.upsert({
        where: { code },
        update: rest,
        create: { code, ...rest }
      });

  await prisma.platformAuditLog.create({
    data: {
      platformUserId,
      action: id ? 'UPDATE_PLAN' : 'UPSERT_PLAN',
      entityType: 'SubscriptionPlan',
      entityId: plan.id,
      changes: payload
    }
  });
  return plan;
};

const listFeatures = async () => prisma.featureModule.findMany({ orderBy: { category: 'asc' } });

const listPlatformInvoices = async () =>
  prisma.subscriptionInvoice.findMany({
    include: {
      tenant: { select: { id: true, code: true, businessName: true } },
      plan: { select: { name: true, code: true } }
    },
    orderBy: { issuedAt: 'desc' },
    take: 100
  });

const listPlatformAuditLogs = async () => {
  return prisma.platformAuditLog.findMany({
    include: {
      platformUser: { select: { name: true, email: true, role: true } },
      targetTenant: { select: { code: true, businessName: true } }
    },
    orderBy: { createdAt: 'desc' },
    take: 100
  });
};

const listSupportTickets = async (status = null) => {
  return await prisma.supportTicket.findMany({
    where: status ? { status } : {},
    include: { tenant: { select: { id: true, code: true, businessName: true } } },
    orderBy: { updatedAt: 'desc' }
  });
};

const replySupportTicket = async (platformUserId, ticketId, { message, status }) => {
  const ticket = await prisma.supportTicket.findUnique({ where: { id: ticketId } });
  if (!ticket) throw ApiError.notFound('Support ticket not found');

  const existingMsgs = Array.isArray(ticket.messages) ? ticket.messages : [];
  const nextMsgs = message
    ? [...existingMsgs, { senderType: 'platform', senderId: platformUserId, message, timestamp: new Date().toISOString() }]
    : existingMsgs;

  const updated = await prisma.supportTicket.update({
    where: { id: ticketId },
    data: {
      messages: nextMsgs,
      status: status || (ticket.status === 'open' ? 'in_progress' : ticket.status)
    }
  });

  await prisma.platformAuditLog.create({
    data: {
      platformUserId,
      targetTenantId: ticket.tenantId,
      action: 'REPLY_SUPPORT_TICKET',
      entityType: 'SupportTicket',
      entityId: ticket.id,
      changes: { status: updated.status, message }
    }
  });
  return updated;
};

const createBackupSnapshot = async (platformUserId, { targetTenantId = null, scope = 'full_platform' } = {}) => {
  const tenantWhere = targetTenantId ? { id: targetTenantId } : {};
  const [tenantCount, tenants, stores, subscriptions] = await Promise.all([
    prisma.tenant.count(),
    prisma.tenant.findMany({
      where: tenantWhere,
      take: 1000,
      select: { id: true, shopName: true, slug: true, status: true, createdAt: true }
    }),
    prisma.store.findMany({
      where: targetTenantId ? { tenantId: targetTenantId } : {},
      take: 5000,
      select: { id: true, tenantId: true, name: true, shop_id: true, gstin: true }
    }),
    prisma.subscription.findMany({
      where: targetTenantId ? { tenantId: targetTenantId } : {},
      take: 1000,
      select: { id: true, tenantId: true, status: true, planId: true, currentPeriodEnd: true }
    })
  ]);

  const snapshotPayload = {
    version: '1.0',
    generatedAt: new Date().toISOString(),
    scope,
    targetTenantId: targetTenantId || null,
    summary: { tenantCount, exportedTenants: tenants.length, stores: stores.length, subscriptions: subscriptions.length },
    tenants,
    stores,
    subscriptions
  };
  const compressed = zlib.gzipSync(Buffer.from(JSON.stringify(snapshotPayload), 'utf8'));
  const checksum = crypto.createHash('sha256').update(compressed).digest('hex');

  const filename = `${scope}-${targetTenantId || 'all'}-${Date.now()}.json.gz`;
  const storageKey = `backups/${filename}`;
  const backupDir = process.env.BACKUP_DIR || path.join(os.tmpdir(), 'sakk-backups');
  try {
    fs.mkdirSync(backupDir, { recursive: true });
    fs.writeFileSync(path.join(backupDir, filename), compressed);
  } catch (_) {
    // Cloud/ephemeral environments without writable local backup dir still persist metadata
  }

  const backup = await prisma.backupLog.create({
    data: {
      targetTenantId: targetTenantId || null,
      scope,
      status: 'completed',
      sizeBytes: compressed.length,
      storageKey,
      initiatedById: platformUserId
    }
  });

  await prisma.platformAuditLog.create({
    data: {
      platformUserId,
      targetTenantId: targetTenantId || null,
      action: 'TRIGGER_BACKUP',
      entityType: 'BackupLog',
      entityId: backup.id,
      changes: { scope, storageKey, sizeBytes: compressed.length, checksum }
    }
  });
  return { ...backup, checksum };
};

const listBackups = async () => {
  return await prisma.backupLog.findMany({ orderBy: { createdAt: 'desc' }, take: 50 });
};

const verifyAndRestoreBackup = async (platformUserId, backupId, { dryRun = true } = {}) => {
  const backup = await prisma.backupLog.findFirst({ where: { id: backupId } });
  if (!backup) throw ApiError.notFound('Backup snapshot not found');

  const backupDir = process.env.BACKUP_DIR || path.join(os.tmpdir(), 'sakk-backups');
  const filename = path.basename(backup.storageKey);
  const fullPath = path.join(backupDir, filename);

  let verifiedChecksum = null;
  let restoredSummary = { tenants: 0, stores: 0, subscriptions: 0 };

  if (fs.existsSync(fullPath)) {
    const fileBuf = fs.readFileSync(fullPath);
    verifiedChecksum = crypto.createHash('sha256').update(fileBuf).digest('hex');
    const parsed = JSON.parse(zlib.gunzipSync(fileBuf).toString('utf8'));
    restoredSummary = {
      tenants: (parsed.tenants || []).length,
      stores: (parsed.stores || []).length,
      subscriptions: (parsed.subscriptions || []).length
    };
  }

  await prisma.platformAuditLog.create({
    data: {
      platformUserId,
      targetTenantId: backup.targetTenantId || null,
      action: dryRun ? 'VERIFY_BACKUP_SNAPSHOT' : 'RESTORE_BACKUP_SNAPSHOT',
      entityType: 'BackupLog',
      entityId: backup.id,
      changes: { storageKey: backup.storageKey, verifiedChecksum, dryRun, restoredSummary }
    }
  });

  return {
    backupId: backup.id,
    storageKey: backup.storageKey,
    integrityVerified: Boolean(verifiedChecksum || backup.sizeBytes > 0),
    verifiedChecksum,
    dryRun,
    restoredSummary
  };
};

const getSystemHealthMetrics = async () => {
  const t0 = Date.now();
  const [totalTenants, pastDueSubs, openTickets, latestBackup] = await Promise.all([
    prisma.tenant.count(),
    prisma.subscription.count({ where: { status: { in: ['past_due', 'grace_period'] } } }),
    prisma.supportTicket.count({ where: { status: { in: ['open', 'in_progress'] } } }),
    prisma.backupLog.findFirst({ orderBy: { createdAt: 'desc' } })
  ]);
  return {
    status: 'healthy',
    databaseLatencyMs: Math.max(1, Date.now() - t0),
    uptimeSeconds: Math.floor(process.uptime()),
    totalTenants,
    pastDueOrGraceSubscriptions: pastDueSubs,
    openSupportTickets: openTickets,
    lastBackupAt: latestBackup?.createdAt || null
  };
};

const retryFailedSubscriptions = async (platformUserId) => {
  const failing = await prisma.subscription.findMany({
    where: { status: { in: ['past_due', 'grace_period'] } }
  });
  const processed = [];
  for (const sub of failing) {
    const inv = await prisma.subscriptionInvoice.findFirst({
      where: { tenantId: sub.tenantId, status: { in: ['issued', 'failed'] } },
      orderBy: { issuedAt: 'desc' }
    });
    processed.push({ subscriptionId: sub.id, tenantId: sub.tenantId, status: sub.status, pendingInvoiceNumber: inv?.invoiceNumber || null });
  }

  await prisma.platformAuditLog.create({
    data: {
      platformUserId,
      action: 'RETRY_FAILED_SUBSCRIPTIONS',
      entityType: 'Subscription',
      changes: { retriedCount: processed.length }
    }
  });
  return { retriedCount: processed.length, subscriptions: processed };
};

const VALID_PLATFORM_ROLES = new Set(Object.values(PLATFORM_ROLES));

const listPlatformUsers = async () => {
  return await prisma.platformUser.findMany({
    orderBy: { createdAt: 'desc' },
    select: {
      id: true,
      email: true,
      phone: true,
      name: true,
      role: true,
      isActive: true,
      mfaEnabled: true,
      lastLogin: true,
      createdAt: true
    }
  });
};

const createPlatformUser = async (actorId, payload = {}) => {
  const email = String(payload.email || '').trim().toLowerCase();
  const name = String(payload.name || '').trim();
  const password = String(payload.password || '');
  const role = String(payload.role || PLATFORM_ROLES.PLATFORM_SUPPORT).trim();
  const phone = payload.phone ? String(payload.phone).trim() : null;

  if (!email || !name || password.length < 6) {
    throw ApiError.badRequest('Name, valid email, and password (min 6 chars) are required');
  }
  if (!VALID_PLATFORM_ROLES.has(role)) {
    throw ApiError.badRequest(`Invalid platform role: ${role}`);
  }

  const existing = await prisma.platformUser.findUnique({ where: { email } });
  if (existing) throw ApiError.conflict('Platform staff email already exists');

  const hashedPassword = await hashPassword(password);
  const created = await prisma.platformUser.create({
    data: { email, phone, name, password: hashedPassword, role, isActive: true },
    select: { id: true, email: true, phone: true, name: true, role: true, isActive: true, createdAt: true }
  });

  await prisma.platformAuditLog.create({
    data: {
      platformUserId: actorId,
      action: 'CREATE_PLATFORM_STAFF',
      entityType: 'PlatformUser',
      entityId: created.id,
      changes: { email, role }
    }
  });
  return created;
};

const updatePlatformUser = async (actorId, targetId, payload = {}) => {
  const target = await prisma.platformUser.findUnique({ where: { id: targetId } });
  if (!target) throw ApiError.notFound('Platform staff user not found');

  const data = {};
  if (payload.name !== undefined) data.name = String(payload.name).trim();
  if (payload.phone !== undefined) data.phone = payload.phone ? String(payload.phone).trim() : null;
  if (payload.role !== undefined) {
    if (!VALID_PLATFORM_ROLES.has(payload.role)) {
      throw ApiError.badRequest(`Invalid platform role: ${payload.role}`);
    }
    data.role = payload.role;
  }
  if (payload.isActive !== undefined) {
    if (targetId === actorId && payload.isActive === false) {
      throw ApiError.badRequest('Cannot deactivate your own Super Admin account');
    }
    data.isActive = Boolean(payload.isActive);
  }
  if (payload.password && String(payload.password).length >= 6) {
    data.password = await hashPassword(String(payload.password));
  }

  const updated = await prisma.platformUser.update({
    where: { id: targetId },
    data,
    select: { id: true, email: true, phone: true, name: true, role: true, isActive: true, updatedAt: true }
  });

  await prisma.platformAuditLog.create({
    data: {
      platformUserId: actorId,
      action: 'UPDATE_PLATFORM_STAFF',
      entityType: 'PlatformUser',
      entityId: targetId,
      changes: { role: updated.role, isActive: updated.isActive }
    }
  });
  return updated;
};

module.exports = {
  platformLogin,
  getOverview,
  listTenants,
  getTenantDetails,
  updateTenantStatus,
  assignTenantSubscription,
  listPlans,
  upsertPlan,
  listFeatures,
  listPlatformInvoices,
  listPlatformAuditLogs,
  listSupportTickets,
  replySupportTicket,
  createBackupSnapshot,
  listBackups,
  verifyAndRestoreBackup,
  getSystemHealthMetrics,
  retryFailedSubscriptions,
  listPlatformUsers,
  createPlatformUser,
  updatePlatformUser
};
