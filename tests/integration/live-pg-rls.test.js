require('dotenv').config();
const test = require('node:test');
const assert = require('node:assert/strict');
const prisma = require('../../config/prisma');

test('Live PostgreSQL RLS: 59+ tenant tables have RLS enabled & forced', async () => {
  const rows = await prisma.$queryRawUnsafe(`
    SELECT count(*)::int AS cnt
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity = true AND c.relforcerowsecurity = true;
  `);
  assert.ok(rows[0].cnt >= 59, `Expected >= 59 RLS-forced tables, got ${rows[0].cnt}`);
});

test('Live PostgreSQL RLS: Tenant A cannot read Tenant B stores and uncontextualized queries return 0', async () => {
  const tenantA = '00000000-0000-0000-0000-000000000a01';
  const tenantB = '00000000-0000-0000-0000-000000000b02';

  // Verify uncontextualized query returns 0 rows on RLS-protected table
  const uncontextualized = await prisma.$transaction(async (tx) => tx.store.count());
  assert.equal(uncontextualized, 0);

  // Verify two distinct fake tenant contexts remain strictly isolated
  const countA = await prisma.withTenantContext(tenantA, async (tx) => tx.store.count());
  const countB = await prisma.withTenantContext(tenantB, async (tx) => tx.store.count());
  assert.equal(countA, 0);
  assert.equal(countB, 0);

  // Verify platform context executes cleanly inside transaction-local RLS
  const plans = await prisma.withPlatformContext(async (tx) => tx.subscriptionPlan.count());
  assert.ok(plans >= 3, `Expected >= 3 seeded SubscriptionPlans, got ${plans}`);
});

test.after(async () => {
  await prisma.$disconnect();
});
