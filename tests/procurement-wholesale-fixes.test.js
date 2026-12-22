const assert = require('assert');
const Module = require('module');

/**
 * Unit tests for PO-01 (PO status authorization + audit) and WS-03 (locked contract rate).
 * Uses in-memory Prisma stub so no live PostgreSQL connection is required.
 */
const run = async () => {
  const originalLoad = Module._load;
  const auditLogs = [];
  let mockPO = null;
  let mockContract = null;

  const mockPrisma = {
    purchaseOrder: {
      findFirst: async () => mockPO,
      update: async ({ data }) => ({ ...mockPO, ...data })
    },
    purchaseOrderItem: {
      deleteMany: async () => ({ count: 0 }),
      createMany: async () => ({ count: 0 })
    },
    metalRateContract: {
      findFirst: async () => mockContract,
      update: async ({ data }) => {
        mockContract = { ...mockContract, ...data };
        return mockContract;
      }
    },
    audit: {
      create: async ({ data }) => {
        auditLogs.push(data);
        return data;
      }
    },
    $transaction: async (fn) => fn(mockPrisma)
  };

  Module._load = function (request, parent, isMain) {
    if (request === '../../config/prisma') return mockPrisma;
    return originalLoad.apply(this, arguments);
  };

  const poService = require('../modules/vendor-purchase/purchase-order.service');
  const wholesaleService = require('../modules/vendor-purchase/wholesale-contracts.service');

  Module._load = originalLoad;

  let passed = 0;
  const test = async (name, fn) => {
    await fn();
    passed += 1;
    console.log(`PASS: ${name}`);
  };

  // --- PO-01 Tests ---
  await test('PO-01: owner cannot update PO status (403)', async () => {
    mockPO = { id: 'po-1', tenantId: 't-1', storeId: 's-1', vendorId: 'v-1', status: 'pending', totalAmount: 1000, items: [] };
    await assert.rejects(
      () => poService.updatePurchaseOrder('po-1', { status: 'approved' }, 't-1', { id: 'owner-1', role: 'business_owner' }),
      (err) => err.statusCode === 403
    );
  });

  await test('PO-01: unassigned vendor cannot update PO status (403)', async () => {
    mockPO = { id: 'po-1', tenantId: 't-1', storeId: 's-1', vendorId: 'v-1', status: 'pending', totalAmount: 1000, items: [] };
    await assert.rejects(
      () => poService.updatePurchaseOrder('po-1', { status: 'approved' }, 't-1', { id: 'v-other', vendorId: 'v-other', role: 'vendor' }),
      (err) => err.statusCode === 403
    );
  });

  await test('PO-01: assigned vendor updates PO status and writes audit log', async () => {
    auditLogs.length = 0;
    mockPO = { id: 'po-1', tenantId: 't-1', storeId: 's-1', vendorId: 'v-1', status: 'pending', totalAmount: 1000, items: [] };
    const updated = await poService.updatePurchaseOrder('po-1', { status: 'approved' }, 't-1', { id: 'u-v1', vendorId: 'v-1', role: 'vendor' });
    assert.strictEqual(updated.status, 'approved');
    assert.strictEqual(auditLogs.length, 1);
    assert.strictEqual(auditLogs[0].action, 'PO_STATUS_UPDATE');
    assert.strictEqual(auditLogs[0].changes.oldStatus, 'pending');
    assert.strictEqual(auditLogs[0].changes.newStatus, 'approved');
  });

  await test('PO-01: assigned stockist can update PO status', async () => {
    auditLogs.length = 0;
    mockPO = { id: 'po-2', tenantId: 't-1', storeId: 's-1', vendorId: 'stk-1', status: 'pending', totalAmount: 2000, items: [] };
    const updated = await poService.updatePurchaseOrder('po-2', { status: 'approved' }, 't-1', { id: 'stk-1', role: 'stockist' });
    assert.strictEqual(updated.status, 'approved');
    assert.strictEqual(auditLogs.length, 1);
  });

  // --- WS-03 Tests ---
  await test('WS-03: Contract A locked at ₹1,000/g, fix 1g = ₹1,000', async () => {
    mockContract = {
      id: 'c-a', tenantId: 't-1', storeId: 's-1', contractNumber: 'UFP-001',
      contractType: 'UNFIXED_PURCHASE', metalType: 'Gold', purity: '24K',
      fineGrams: 10, fixedGrams: 0, lockedRatePerGram: 1000, totalValueInr: 0, status: 'open'
    };
    const res = await wholesaleService.fixContractRate('t-1', 'c-a', { gramsToFix: 1 }, 'u-1');
    assert.strictEqual(res.totalValueInr, 1000);
    assert.strictEqual(res.lockedRatePerGram, 1000);
  });

  await test('WS-03: Contract A locked at ₹1,000/g, fix 2.5g = ₹2,500', async () => {
    mockContract = {
      id: 'c-a', tenantId: 't-1', storeId: 's-1', contractNumber: 'UFP-001',
      contractType: 'UNFIXED_PURCHASE', metalType: 'Gold', purity: '24K',
      fineGrams: 10, fixedGrams: 0, lockedRatePerGram: 1000, totalValueInr: 0, status: 'open'
    };
    const res = await wholesaleService.fixContractRate('t-1', 'c-a', { gramsToFix: 2.5 }, 'u-1');
    assert.strictEqual(res.totalValueInr, 2500);
  });

  await test('WS-03: Contract B locked at ₹2,000/g, fix 1g = ₹2,000', async () => {
    mockContract = {
      id: 'c-b', tenantId: 't-1', storeId: 's-1', contractNumber: 'UFP-002',
      contractType: 'UNFIXED_PURCHASE', metalType: 'Gold', purity: '24K',
      fineGrams: 5, fixedGrams: 0, lockedRatePerGram: 2000, totalValueInr: 0, status: 'open'
    };
    const res = await wholesaleService.fixContractRate('t-1', 'c-b', { gramsToFix: 1 }, 'u-1');
    assert.strictEqual(res.totalValueInr, 2000);
  });

  await test('WS-03: missing locked rate rejects with 400 (no default 7500 fallback)', async () => {
    mockContract = {
      id: 'c-x', tenantId: 't-1', storeId: 's-1', contractNumber: 'UFP-003',
      contractType: 'UNFIXED_PURCHASE', metalType: 'Gold', purity: '24K',
      fineGrams: 5, fixedGrams: 0, lockedRatePerGram: 0, totalValueInr: 0, status: 'open'
    };
    await assert.rejects(
      () => wholesaleService.fixContractRate('t-1', 'c-x', { gramsToFix: 1 }, 'u-1'),
      (err) => err.statusCode === 400
    );
  });

  console.log(`\nALL ${passed}/8 TESTS PASSED`);
};

run().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
