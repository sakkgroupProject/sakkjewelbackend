process.env.NODE_ENV = 'test';
process.env.DISABLE_QUEUES = 'true';
require('dotenv').config();
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const app = require('../../app');
const prisma = require('../../config/prisma');

let server;
let baseUrl;

const api = async (path, { method = 'GET', token = null, headers = {}, body = null } = {}) => {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers
    },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  let json = null;
  try {
    json = await res.json();
  } catch { /* non-json */ }
  return { status: res.status, json };
};

const loginUser = async (phone, password) => {
  const res = await api('/api/v1/auth/login', {
    method: 'POST',
    body: { phone, password }
  });
  assert.equal(res.status, 200, `Login failed for ${phone}: ${JSON.stringify(res.json)}`);
  const d = res.json?.data || {};
  return {
    token: d.tokens?.accessToken || d.accessToken,
    user: d.user,
    tenant: d.tenant,
    branches: d.branches || []
  };
};

test.before(async () => {
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await prisma.$disconnect();
});

test('1. Health & Unauthenticated Guard', async () => {
  const h = await api('/health');
  assert.equal(h.status, 200);
  assert.equal(h.json.success, true);

  const unauth = await api('/api/v1/branches');
  assert.equal(unauth.status, 401);
});

test('2. Platform Super Admin Login & Overview on Live Neon DB', async () => {
  const platEmail = process.env.PLATFORM_ADMIN_EMAIL || 'superadmin@sakkjewelerp.com';
  const platPass = process.env.PLATFORM_ADMIN_PASSWORD || 'Platform@1234';
  const loginRes = await api('/api/v1/platform/auth/login', {
    method: 'POST',
    body: { email: platEmail, password: platPass }
  });
  assert.equal(loginRes.status, 200, `Platform login failed: ${JSON.stringify(loginRes.json)}`);
  const platToken = loginRes.json?.data?.tokens?.accessToken || loginRes.json?.data?.accessToken;
  assert.ok(platToken, 'Platform token missing');

  const ov = await api('/api/v1/platform/overview', { token: platToken });
  assert.equal(ov.status, 200);
  const tenants = await api('/api/v1/platform/tenants', { token: platToken });
  assert.equal(tenants.status, 200);
  const list = tenants.json?.data?.items || tenants.json?.data?.tenants || tenants.json?.data || [];
  assert.ok(list.length >= 2, 'Expected both ABC Jewellers and XYZ Jewellers in platform tenants');
});

test('3. Cross-Tenant Isolation: ABC Jewellers (TEN-001) vs XYZ Jewellers (TEN-002)', async () => {
  const abc = await loginUser('9800000001', 'Owner@1234');
  const xyz = await loginUser('9800000002', 'Owner@1234');

  assert.equal(abc.tenant.code, 'TEN-001');
  assert.equal(xyz.tenant.code, 'TEN-002');

  // ABC sees its 2 branches and 3 products
  const abcBranches = await api('/api/v1/branches', { token: abc.token });
  assert.equal(abcBranches.status, 200);
  const abcProds = await api('/api/v1/products', { token: abc.token });
  assert.equal(abcProds.status, 200);
  const abcProdList = abcProds.json?.data?.items || abcProds.json?.data?.products || abcProds.json?.data || [];
  assert.ok(abcProdList.length >= 3, 'ABC should see its 3 seeded products');

  // XYZ sees ONLY its own branches and 0 ABC products
  const xyzBranches = await api('/api/v1/branches', { token: xyz.token });
  assert.equal(xyzBranches.status, 200);
  const xyzBranchCodes = (xyzBranches.json?.data?.branches || xyzBranches.json?.data || []).map((b) => b.shop_id);
  assert.ok(xyzBranchCodes.includes('XYZ-DEL-01') && !xyzBranchCodes.includes('ABC-MUM-01'));

  const xyzProds = await api('/api/v1/products', { token: xyz.token });
  assert.equal(xyzProds.status, 200);
  const xyzProdList = xyzProds.json?.data?.items || xyzProds.json?.data?.products || xyzProds.json?.data || [];
  assert.equal(xyzProdList.length, 0, 'XYZ must see 0 products belonging to ABC');

  // Spoofed cross-tenant header & branch ID must be rejected with 403
  const spoofTenant = await api('/api/v1/products', {
    token: xyz.token,
    headers: { 'x-tenant-id': abc.tenant.id }
  });
  assert.equal(spoofTenant.status, 403);

  const spoofBranch = await api('/api/v1/pos-orders', {
    token: xyz.token,
    headers: { 'x-shop-id': 'ABC-MUM-01' }
  });
  assert.equal(spoofBranch.status, 403);
});

test('4. Branch Isolation & RBAC Across All Seeded Roles', async () => {
  // Branch Manager (Mumbai only)
  const bm = await loginUser('9800000103', 'TestRole@1234');
  const bmMum = await api('/api/v1/pos-orders', { token: bm.token, headers: { 'x-shop-id': 'ABC-MUM-01' } });
  assert.equal(bmMum.status, 200);
  const bmPune = await api('/api/v1/pos-orders', { token: bm.token, headers: { 'x-shop-id': 'ABC-PUN-02' } });
  assert.equal(bmPune.status, 403, 'Branch manager must not access unassigned Pune branch');

  // Cashier: allowed POS, denied Accounting & Product Delete & Platform
  const cashier = await loginUser('9800000105', 'TestRole@1234');
  const cashierOrders = await api('/api/v1/pos-orders', { token: cashier.token, headers: { 'x-shop-id': 'ABC-MUM-01' } });
  assert.equal(cashierOrders.status, 200);
  const cashierCoa = await api('/api/v1/accounting/coa', { token: cashier.token });
  assert.equal(cashierCoa.status, 403);
  const cashierPlat = await api('/api/v1/platform/overview', { token: cashier.token });
  assert.ok([401, 403].includes(cashierPlat.status));

  // Accountant: allowed Trial Balance & GSTR-1/3B
  const acc = await loginUser('9800000109', 'TestRole@1234');
  const tb = await api('/api/v1/accounting/trial-balance', { token: acc.token });
  assert.equal(tb.status, 200);
  const gstr1 = await api('/api/v1/reports/gstr-1', { token: acc.token });
  assert.equal(gstr1.status, 200);
  const gstr3b = await api('/api/v1/reports/gstr-3b', { token: acc.token });
  assert.equal(gstr3b.status, 200);

  // Inventory Manager & Purchase Manager
  const inv = await loginUser('9800000107', 'TestRole@1234');
  assert.equal((await api('/api/v1/branches/transfers', { token: inv.token })).status, 200);
  const pm = await loginUser('9800000108', 'TestRole@1234');
  assert.equal((await api('/api/v1/procurement/vendors', { token: pm.token })).status, 200);
  assert.equal((await api('/api/v1/procurement/purchase-orders', { token: pm.token })).status, 200);

  // Customer (role: user) blocked from Admin & POS
  const cust = await loginUser('9800000999', 'TestRole@1234');
  assert.equal((await api('/api/v1/admin/dashboard', { token: cust.token })).status, 403);
  assert.equal((await api('/api/v1/pos-orders', { token: cust.token })).status, 403);
});

test('5. Live POS Cart Calculation, Gold Rates & Cashbook on Neon DB', async () => {
  const owner = await loginUser('9800000001', 'Owner@1234');
  const rates = await api('/api/v1/gold-rates/current', { token: owner.token });
  assert.equal(rates.status, 200);

  const prodsRes = await api('/api/v1/products', { token: owner.token });
  const prod = (prodsRes.json?.data?.items || prodsRes.json?.data?.products || prodsRes.json?.data || [])[0];
  assert.ok(prod?.id, 'Seeded product missing');

  const calc = await api('/api/v1/pos-orders/calculate-cart', {
    method: 'POST',
    token: owner.token,
    headers: { 'x-shop-id': 'ABC-MUM-01' },
    body: {
      items: [{ productId: prod.id, quantity: 1 }],
      discount: 0
    }
  });
  assert.equal(calc.status, 200, `Cart calc failed: ${JSON.stringify(calc.json)}`);
  assert.ok(Number(calc.json?.data?.summary?.total || calc.json?.data?.grandTotal || calc.json?.data?.totalAmount || 0) > 0);

  const cb = await api('/api/v1/accounting/cashbook/ABC-MUM-01', { token: owner.token });
  assert.equal(cb.status, 200);
});
