/**
 * SAKK JEWEL ERP — Multi-Tenant & Multi-Branch Isolation Test Suite
 *
 * Verifies server-enforced isolation between Tenant A (ABC Jewellers) and Tenant B (XYZ Jewellers),
 * branch membership checks, subscription quotas & expiry grace read-only mode,
 * action-level RBAC, and immutable branch invoice snapshot & FY sequence separation.
 *
 * Run with: node --test backend/tests/tenant-isolation.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

// ---------------------------------------------------------------------------
// In-memory Prisma mock state representing two isolated businesses & 4 branches
// ---------------------------------------------------------------------------
const dbState = {
  tenants: {
    TENANT_A: {
      id: 'TENANT_A',
      code: 'ABCJEW',
      businessName: 'ABC Jewellers',
      legalName: 'ABC Jewellers Pvt Ltd',
      ownerPhone: '9876543210',
      ownerEmail: 'owner@abcjewellers.com',
      status: 'active',
      settings: { defaultGstRate: 3 },
      subscription: {
        id: 'SUB_A',
        status: 'active',
        billingCycle: 'monthly',
        extraBranches: 0,
        extraUsers: 0,
        addOnModules: [],
        plan: {
          code: 'starter',
          name: 'Starter',
          maxBranches: 1,
          maxUsers: 5,
          features: ['pos', 'billing', 'inventory_basic', 'customers']
        }
      }
    },
    TENANT_B: {
      id: 'TENANT_B',
      code: 'XYZJEW',
      businessName: 'XYZ Jewellers',
      legalName: 'XYZ Jewellers LLP',
      ownerPhone: '9123456780',
      ownerEmail: 'owner@xyzjewellers.com',
      status: 'active',
      settings: { defaultGstRate: 3 },
      subscription: {
        id: 'SUB_B',
        status: 'expired',
        trialEndsAt: new Date(Date.now() - 86400000).toISOString(),
        extraBranches: 0,
        extraUsers: 0,
        addOnModules: [],
        plan: {
          code: 'growth',
          name: 'Growth',
          maxBranches: 3,
          maxUsers: 20,
          features: ['pos', 'billing', 'inventory_advanced', 'multi_branch', 'schemes']
        }
      }
    }
  },
  stores: [
    {
      id: 'BRANCH_A1',
      tenantId: 'TENANT_A',
      shop_id: 'ABC-MUM-01',
      name: 'Main Branch — Mumbai',
      address: 'Zaveri Bazar, Mumbai',
      city: 'Mumbai',
      state: 'Maharashtra',
      pincode: '400002',
      phone: '9876543210',
      gstin: '27ABCDE1234F1Z5',
      stateCode: '27',
      isPrimary: true,
      isActive: true,
      status: 'active',
      invoiceSettings: {
        businessName: 'ABC JEWELLERS',
        displayName: 'ABC JEWELLERS — Mumbai Flagship',
        address: 'Shop 12, Zaveri Bazar, Mumbai, Maharashtra 400002',
        phone: '9876543210',
        gstin: '27ABCDE1234F1Z5',
        stateCode: '27',
        invoicePrefix: 'ABC-MUM',
        invoiceFooter: 'Thank you for shopping with ABC JEWELLERS',
        invoiceTemplateId: 'a4'
      }
    },
    {
      id: 'BRANCH_A2',
      tenantId: 'TENANT_A',
      shop_id: 'ABC-PUN-02',
      name: 'Pune Showroom',
      address: 'Laxmi Road, Pune',
      city: 'Pune',
      state: 'Maharashtra',
      pincode: '411030',
      phone: '9876543211',
      gstin: '27ABCDE1234F2Z4',
      stateCode: '27',
      isPrimary: false,
      isActive: true,
      status: 'active',
      invoiceSettings: {
        businessName: 'ABC JEWELLERS',
        displayName: 'ABC JEWELLERS — Pune Branch',
        invoicePrefix: 'ABC-PUN',
        gstin: '27ABCDE1234F2Z4',
        invoiceTemplateId: 'a5'
      }
    },
    {
      id: 'BRANCH_B1',
      tenantId: 'TENANT_B',
      shop_id: 'XYZ-DEL-01',
      name: 'South Ex Flagship — Delhi',
      address: 'South Extension II, New Delhi',
      city: 'New Delhi',
      state: 'Delhi',
      pincode: '110049',
      phone: '9123456780',
      gstin: '07XYZAB5678G1Z1',
      stateCode: '07',
      isPrimary: true,
      isActive: true,
      status: 'active',
      invoiceSettings: {
        businessName: 'XYZ JEWELLERS LLP',
        displayName: 'XYZ JEWELLERS — Delhi',
        invoicePrefix: 'XYZ-DEL',
        gstin: '07XYZAB5678G1Z1',
        stateCode: '07',
        invoiceTemplateId: 'thermal_80mm'
      }
    }
  ],
  memberships: {
    'TENANT_A:USER_A_OWNER': {
      id: 'MEM_A_OWNER',
      tenantId: 'TENANT_A',
      userId: 'USER_A_OWNER',
      roleCode: 'business_owner',
      primaryBranchId: 'BRANCH_A1',
      authorizedBranchIds: [],
      canAccessAllBranches: true,
      canApproveManagementOtp: true,
      isActive: true,
      terminatedAt: null
    },
    'TENANT_A:USER_A_MGR_1': {
      id: 'MEM_A_MGR',
      tenantId: 'TENANT_A',
      userId: 'USER_A_MGR_1',
      roleCode: 'branch_manager',
      primaryBranchId: 'BRANCH_A1',
      authorizedBranchIds: ['BRANCH_A1'],
      canAccessAllBranches: false,
      canApproveManagementOtp: true,
      isActive: true,
      terminatedAt: null
    },
    'TENANT_A:USER_A_CASHIER': {
      id: 'MEM_A_CASH',
      tenantId: 'TENANT_A',
      userId: 'USER_A_CASHIER',
      roleCode: 'cashier',
      primaryBranchId: 'BRANCH_A1',
      authorizedBranchIds: ['BRANCH_A1'],
      canAccessAllBranches: false,
      canApproveManagementOtp: false,
      isActive: true,
      terminatedAt: null
    },
    'TENANT_A:USER_A_TERMINATED': {
      id: 'MEM_A_TERM',
      tenantId: 'TENANT_A',
      userId: 'USER_A_TERMINATED',
      roleCode: 'cashier',
      primaryBranchId: 'BRANCH_A1',
      authorizedBranchIds: ['BRANCH_A1'],
      canAccessAllBranches: false,
      canApproveManagementOtp: false,
      isActive: false,
      terminatedAt: new Date()
    },
    'TENANT_B:USER_B_OWNER': {
      id: 'MEM_B_OWNER',
      tenantId: 'TENANT_B',
      userId: 'USER_B_OWNER',
      roleCode: 'business_owner',
      primaryBranchId: 'BRANCH_B1',
      authorizedBranchIds: [],
      canAccessAllBranches: true,
      canApproveManagementOtp: true,
      isActive: true,
      terminatedAt: null
    }
  },
  sequences: {}
};

const prismaMock = {
  tenant: {
    findUnique: async ({ where }) => dbState.tenants[where.id] || null
  },
  tenantMembership: {
    findUnique: async ({ where }) => {
      const k = `${where.tenantId_userId.tenantId}:${where.tenantId_userId.userId}`;
      return dbState.memberships[k] || null;
    },
    count: async ({ where }) =>
      Object.values(dbState.memberships).filter(
        (m) => m.tenantId === where.tenantId && m.isActive && !m.terminatedAt
      ).length
  },
  store: {
    findFirst: async ({ where }) => {
      return (
        dbState.stores.find((s) => {
          if (where.tenantId && s.tenantId !== where.tenantId) return false;
          if (where.OR) {
            return where.OR.some((cond) =>
              Object.entries(cond).every(([k, v]) => s[k] === v)
            );
          }
          if (where.id && s.id !== where.id) return false;
          if (where.isPrimary !== undefined && s.isPrimary !== where.isPrimary) return false;
          return true;
        }) || null
      );
    },
    count: async ({ where }) =>
      dbState.stores.filter((s) => s.tenantId === where.tenantId && s.status !== 'closed').length
  },
  invoiceSequence: {
    upsert: async ({ where, update, create }) => {
      const key = JSON.stringify(where.tenantId_storeId_docType_financialYear);
      if (!dbState.sequences[key]) {
        dbState.sequences[key] = { ...create };
      } else {
        dbState.sequences[key].lastNumber += update.lastNumber.increment;
      }
      return dbState.sequences[key];
    }
  }
};

// Intercept require('../config/prisma') so tests run cleanly with zero live DB required
const originalLoad = Module._load;
const prismaPath = path.resolve(__dirname, '../config/prisma.js');
Module._load = function (request, parent, isMain) {
  if (parent) {
    const resolved = Module._resolveFilename(request, parent, isMain);
    if (resolved === prismaPath) {
      return prismaMock;
    }
  }
  return originalLoad.call(this, request, parent, isMain);
};

const { resolveTenantContext } = require('../middlewares/tenantContext.middleware');
const { resolveBranchContext } = require('../middlewares/branchAccess.middleware');
const {
  requireActiveSubscription,
  requireFeature,
  checkBranchQuota
} = require('../middlewares/subscriptionGuard.middleware');
const { checkPermission } = require('../middlewares/rbac.middleware');
const { PERMISSIONS } = require('../utils/constants');
const { nextBranchDocumentNumber, buildBusinessSnapshot } = require('../utils/businessSnapshot');

const runMiddleware = (mw, req) =>
  new Promise((resolve) => {
    const headers = {};
    const res = {
      setHeader: (k, v) => {
        headers[k] = v;
      }
    };
    mw(req, res, (err) => resolve({ err, req, headers }));
  });

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('1. Rejects spoofed cross-tenant header even if valid JWT belongs to Tenant A', async () => {
  const req = {
    user: { id: 'USER_A_OWNER', tenantId: 'TENANT_A', role: 'business_owner' },
    headers: { 'x-tenant-id': 'TENANT_B' }
  };
  const { err } = await runMiddleware(resolveTenantContext, req);
  assert.ok(err);
  assert.equal(err.statusCode, 403);
  assert.match(err.message, /Cross-tenant access denied/i);
});

test('2. Blocks terminated employee immediately after membership revocation', async () => {
  const req = {
    user: { id: 'USER_A_TERMINATED', tenantId: 'TENANT_A', role: 'cashier' },
    headers: {}
  };
  const { err } = await runMiddleware(resolveTenantContext, req);
  assert.ok(err);
  assert.equal(err.statusCode, 403);
  assert.match(err.message, /revoked or deactivated/i);
});

test('3. Prevents Tenant A user from accessing Tenant B branch ID', async () => {
  const req = {
    user: { id: 'USER_A_OWNER', tenantId: 'TENANT_A', role: 'business_owner' },
    headers: { 'x-shop-id': 'BRANCH_B1' },
    method: 'GET'
  };
  await runMiddleware(resolveTenantContext, req);
  const { err } = await runMiddleware(resolveBranchContext({ required: true }), req);
  assert.ok(err);
  assert.equal(err.statusCode, 403);
  assert.match(err.message, /does not belong to your shop/i);
});

test('4. Branch manager restricted to Branch A1 cannot access Branch A2, whereas Business Owner can', async () => {
  const mgrReq = {
    user: { id: 'USER_A_MGR_1', tenantId: 'TENANT_A', role: 'branch_manager' },
    headers: { 'x-shop-id': 'BRANCH_A2' },
    method: 'GET'
  };
  await runMiddleware(resolveTenantContext, mgrReq);
  const mgrRes = await runMiddleware(resolveBranchContext({ required: true }), mgrReq);
  assert.ok(mgrRes.err);
  assert.equal(mgrRes.err.statusCode, 403);

  const ownerReq = {
    user: { id: 'USER_A_OWNER', tenantId: 'TENANT_A', role: 'business_owner' },
    headers: { 'x-shop-id': 'BRANCH_A2' },
    method: 'GET'
  };
  await runMiddleware(resolveTenantContext, ownerReq);
  const ownerRes = await runMiddleware(resolveBranchContext({ required: true }), ownerReq);
  assert.equal(ownerRes.err, undefined);
  assert.equal(ownerReq.branchId, 'BRANCH_A2');
});

test('5. Subscription quota rejects 2nd branch creation on Starter plan (maxBranches = 1)', async () => {
  const req = {
    tenantId: 'TENANT_A',
    subscription: dbState.tenants.TENANT_A.subscription
  };
  // dbState already has 2 stores under TENANT_A vs Starter maxBranches=1
  const { err } = await runMiddleware(checkBranchQuota, req);
  assert.ok(err);
  assert.equal(err.statusCode, 403);
  assert.match(err.message, /Branch limit reached/i);
});

test('6. Expired subscription blocks POST writes (402) while preserving GET read-only export', async () => {
  const readReq = {
    method: 'GET',
    tenant: dbState.tenants.TENANT_B,
    subscription: dbState.tenants.TENANT_B.subscription
  };
  const readRes = await runMiddleware(requireActiveSubscription({ allowReadOnly: true }), readReq);
  assert.equal(readRes.err, undefined);
  assert.equal(readRes.headers['X-Subscription-Status'], 'expired');

  const writeReq = {
    method: 'POST',
    tenant: dbState.tenants.TENANT_B,
    subscription: dbState.tenants.TENANT_B.subscription
  };
  const writeRes = await runMiddleware(requireActiveSubscription({ allowReadOnly: true }), writeReq);
  assert.ok(writeRes.err);
  assert.equal(writeRes.err.statusCode, 402);
});

test('7. Feature entitlement blocks multi_branch on Starter plan and allows on Growth plan', async () => {
  const starterRes = await runMiddleware(requireFeature('multi_branch'), {
    subscription: dbState.tenants.TENANT_A.subscription
  });
  assert.ok(starterRes.err);
  assert.equal(starterRes.err.statusCode, 403);

  const growthRes = await runMiddleware(requireFeature('multi_branch'), {
    subscription: dbState.tenants.TENANT_B.subscription
  });
  assert.equal(growthRes.err, undefined);
});

test('8. Action-level RBAC denies cashier from cancelling or refunding bills', async () => {
  const req = {
    user: { id: 'USER_A_CASHIER', tenantId: 'TENANT_A', role: 'cashier' },
    headers: {}
  };
  await runMiddleware(resolveTenantContext, req);

  const createRes = await runMiddleware(checkPermission(PERMISSIONS.BILLING_CREATE), req);
  assert.equal(createRes.err, undefined);

  const cancelRes = await runMiddleware(checkPermission(PERMISSIONS.BILLING_CANCEL), req);
  assert.ok(cancelRes.err);
  assert.equal(cancelRes.err.statusCode, 403);

  const refundRes = await runMiddleware(checkPermission(PERMISSIONS.BILLING_REFUND), req);
  assert.ok(refundRes.err);
  assert.equal(refundRes.err.statusCode, 403);
});

test('9. Shop & branch billing snapshot and sequential FY numbering stay strictly isolated per branch', async () => {
  const snapA1 = await buildBusinessSnapshot({ tenantId: 'TENANT_A', storeId: 'BRANCH_A1' });
  const snapB1 = await buildBusinessSnapshot({ tenantId: 'TENANT_B', storeId: 'BRANCH_B1' });

  assert.equal(snapA1.businessName, 'ABC JEWELLERS');
  assert.equal(snapA1.gstin, '27ABCDE1234F1Z5');
  assert.equal(snapA1.invoicePrefix, 'ABC-MUM');

  assert.equal(snapB1.businessName, 'XYZ JEWELLERS LLP');
  assert.equal(snapB1.gstin, '07XYZAB5678G1Z1');
  assert.equal(snapB1.invoicePrefix, 'XYZ-DEL');
  assert.equal(snapB1.invoiceTemplateId, 'thermal_80mm');

  // Sequentially generate bill numbers across Tenant A Branch 1 vs Tenant A Branch 2 vs Tenant B
  const numA1_1 = await nextBranchDocumentNumber({
    tenantId: 'TENANT_A',
    storeId: 'BRANCH_A1',
    prefix: snapA1.invoicePrefix
  });
  const numA1_2 = await nextBranchDocumentNumber({
    tenantId: 'TENANT_A',
    storeId: 'BRANCH_A1',
    prefix: snapA1.invoicePrefix
  });
  const numB1_1 = await nextBranchDocumentNumber({
    tenantId: 'TENANT_B',
    storeId: 'BRANCH_B1',
    prefix: snapB1.invoicePrefix
  });

  assert.match(numA1_1, /^ABC-MUM-\d{2}-\d{2}-000001$/);
  assert.match(numA1_2, /^ABC-MUM-\d{2}-\d{2}-000002$/);
  assert.match(numB1_1, /^XYZ-DEL-\d{2}-\d{2}-000001$/);
});
