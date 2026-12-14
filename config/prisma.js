const { AsyncLocalStorage } = require('async_hooks');
const { PrismaPg } = require('@prisma/adapter-pg');
const { Pool } = require('pg');
const { PrismaClient } = require('@prisma/client');
const logger = require('../utils/logger');

// Load environment variables if needed
require('dotenv').config();

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  logger.error('DATABASE_URL is missing in environment variables.');
}

const usesCloudTls = Boolean(connectionString && /sslmode=require|neon\.tech|amazonaws\.com/i.test(connectionString));

const pool = new Pool({
  connectionString,
  max: parseInt(process.env.PG_POOL_MAX, 10) || 15,
  idleTimeoutMillis: parseInt(process.env.PG_IDLE_TIMEOUT_MS, 10) || 30000,
  connectionTimeoutMillis: parseInt(process.env.PG_CONNECT_TIMEOUT_MS, 10) || 30000,
  ...(usesCloudTls ? { ssl: { rejectUnauthorized: process.env.PG_SSL_REJECT_UNAUTHORIZED === 'true' } } : {})
});
const adapter = new PrismaPg(pool);

const prisma = new PrismaClient({
  adapter,
  log: ['warn', 'error'],
});

const rlsStorage = new AsyncLocalStorage();
const rawTransaction = prisma.$transaction.bind(prisma);
const rawDisconnect = prisma.$disconnect.bind(prisma);

let appRoleAvailablePromise = null;
const isAppRoleAvailable = async () => {
  if (process.env.SAKK_ENFORCE_RLS === 'false') return false;
  if (!appRoleAvailablePromise) {
    appRoleAvailablePromise = pool
      .query("SELECT 1 FROM pg_roles WHERE rolname = 'sakk_app_role' LIMIT 1")
      .then((res) => (res?.rowCount || 0) > 0)
      .catch(() => false);
  }
  return appRoleAvailablePromise;
};

// Automatically propagate request-scoped RLS tenant context into every Prisma transaction
prisma.$transaction = async (arg, txOptions) => {
  if (typeof arg !== 'function') {
    return await rawTransaction(arg, txOptions);
  }
  const ctx = rlsStorage.getStore();
  const useAppRole = await isAppRoleAvailable();
  const effectiveTxOptions = { maxWait: 10000, timeout: 15000, ...(txOptions || {}) };
  return await rawTransaction(async (tx) => {
    if (useAppRole && typeof tx.$executeRawUnsafe === 'function') {
      await tx.$executeRawUnsafe('SET LOCAL ROLE sakk_app_role');
    }
    if (ctx && typeof tx.$executeRaw === 'function') {
      if (ctx.isPlatformAdmin) {
        await tx.$executeRaw`SELECT set_config('app.is_platform_admin', 'true', true)`;
      } else if (ctx.tenantId) {
        await tx.$executeRaw`SELECT set_config('app.is_platform_admin', 'false', true)`;
        await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${String(ctx.tenantId)}, true)`;
      }
    }
    return await arg(tx);
  }, effectiveTxOptions);
};

prisma.$disconnect = async () => {
  try {
    await rawDisconnect();
  } finally {
    await pool.end().catch(() => {});
  }
};

/**
 * Execute work inside a transaction pinned to Postgres RLS tenant context (`rls.sql`).
 */
const withTenantContext = async (tenantId, fn, txOptions = {}) => {
  if (!tenantId) throw new Error('tenantId is required for withTenantContext');
  return await rlsStorage.run({ tenantId: String(tenantId), isPlatformAdmin: false }, async () => {
    return await prisma.$transaction(fn, txOptions);
  });
};

/**
 * Execute work inside a transaction flagged with platform-admin RLS bypass (`rls.sql`).
 */
const withPlatformContext = async (fn, txOptions = {}) => {
  return await rlsStorage.run({ isPlatformAdmin: true, tenantId: null }, async () => {
    return await prisma.$transaction(fn, txOptions);
  });
};

const runWithTenantRls = (tenantId, fn) => rlsStorage.run({ tenantId: String(tenantId), isPlatformAdmin: false }, fn);
const runWithPlatformRls = (fn) => rlsStorage.run({ isPlatformAdmin: true, tenantId: null }, fn);

prisma.rlsStorage = rlsStorage;
prisma.withTenantContext = withTenantContext;
prisma.withPlatformContext = withPlatformContext;
prisma.runWithTenantRls = runWithTenantRls;
prisma.runWithPlatformRls = runWithPlatformRls;

module.exports = prisma;
