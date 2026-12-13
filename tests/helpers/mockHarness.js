/**
 * SAKK JEWEL ERP — Offline In-Memory Test Harness
 *
 * Provides deterministic in-memory Prisma, Decimal, Cache, JWT, Bcrypt, and Razorpay
 * mocks via Node's Module._load hook so the real Express controllers, services,
 * middlewares, and utilities execute end-to-end without external Postgres/Redis/npm deps.
 */
const Module = require('node:module');
const path = require('node:path');
const crypto = require('node:crypto');

class MockDecimal {
  constructor(val = 0) {
    if (val instanceof MockDecimal) {
      this.val = val.val;
    } else {
      const n = Number(val);
      this.val = Number.isFinite(n) ? n : 0;
    }
  }
  static max(...args) {
    const nums = args.map((a) => new MockDecimal(a).val);
    return new MockDecimal(Math.max(...nums));
  }
  plus(other) {
    return new MockDecimal(this.val + new MockDecimal(other).val);
  }
  minus(other) {
    return new MockDecimal(this.val - new MockDecimal(other).val);
  }
  times(other) {
    return new MockDecimal(this.val * new MockDecimal(other).val);
  }
  dividedBy(other) {
    const d = new MockDecimal(other).val;
    return new MockDecimal(d === 0 ? 0 : this.val / d);
  }
  gt(other) {
    return this.val > new MockDecimal(other).val;
  }
  gte(other) {
    return this.val >= new MockDecimal(other).val;
  }
  lt(other) {
    return this.val < new MockDecimal(other).val;
  }
  lte(other) {
    return this.val <= new MockDecimal(other).val;
  }
  toFixed(digits = 2) {
    return this.val.toFixed(digits);
  }
  toNumber() {
    return this.val;
  }
  toString() {
    return String(this.val);
  }
}

const clone = (v) => {
  if (v === undefined || v === null) return v;
  try {
    return structuredClone(v);
  } catch {
    return v;
  }
};

const matchesCondition = (recordVal, cond) => {
  if (cond === null) return recordVal === null || recordVal === undefined;
  if (cond && typeof cond === 'object' && !(cond instanceof Date) && !Array.isArray(cond)) {
    if ('equals' in cond) {
      const a = recordVal == null ? '' : String(recordVal);
      const b = cond.equals == null ? '' : String(cond.equals);
      return cond.mode === 'insensitive' ? a.toLowerCase() === b.toLowerCase() : recordVal === cond.equals;
    }
    if ('in' in cond) {
      const arr = cond.in || [];
      if (cond.mode === 'insensitive') {
        const lower = String(recordVal || '').toLowerCase();
        return arr.some((x) => String(x || '').toLowerCase() === lower);
      }
      return arr.includes(recordVal);
    }
    if ('notIn' in cond) {
      return !(cond.notIn || []).includes(recordVal);
    }
    if ('not' in cond) {
      if (cond.not === null) return recordVal !== null && recordVal !== undefined;
      return recordVal !== cond.not;
    }
    if ('contains' in cond) {
      const hay = String(recordVal || '');
      const needle = String(cond.contains || '');
      return cond.mode === 'insensitive'
        ? hay.toLowerCase().includes(needle.toLowerCase())
        : hay.includes(needle);
    }
    if ('startsWith' in cond) {
      const hay = String(recordVal || '');
      const needle = String(cond.startsWith || '');
      return cond.mode === 'insensitive'
        ? hay.toLowerCase().startsWith(needle.toLowerCase())
        : hay.startsWith(needle);
    }
    if ('endsWith' in cond) {
      const hay = String(recordVal || '');
      const needle = String(cond.endsWith || '');
      return cond.mode === 'insensitive'
        ? hay.toLowerCase().endsWith(needle.toLowerCase())
        : hay.endsWith(needle);
    }
    if ('gte' in cond || 'gt' in cond || 'lte' in cond || 'lt' in cond) {
      const v = recordVal instanceof Date ? recordVal.getTime() : new Date(recordVal).getTime() || Number(recordVal);
      if ('gte' in cond) {
        const c = cond.gte instanceof Date ? cond.gte.getTime() : new Date(cond.gte).getTime() || Number(cond.gte);
        if (!(v >= c)) return false;
      }
      if ('gt' in cond) {
        const c = cond.gt instanceof Date ? cond.gt.getTime() : new Date(cond.gt).getTime() || Number(cond.gt);
        if (!(v > c)) return false;
      }
      if ('lte' in cond) {
        const c = cond.lte instanceof Date ? cond.lte.getTime() : new Date(cond.lte).getTime() || Number(cond.lte);
        if (!(v <= c)) return false;
      }
      if ('lt' in cond) {
        const c = cond.lt instanceof Date ? cond.lt.getTime() : new Date(cond.lt).getTime() || Number(cond.lt);
        if (!(v < c)) return false;
      }
      return true;
    }
    if ('some' in cond) {
      return Array.isArray(recordVal) && recordVal.some((item) => matchesWhere(item, cond.some));
    }
    if ('is' in cond) {
      return recordVal ? matchesWhere(recordVal, cond.is) : false;
    }
    if (recordVal && typeof recordVal === 'object' && !(recordVal instanceof Date) && !Array.isArray(recordVal)) {
      return matchesWhere(recordVal, cond);
    }
  }
  return recordVal === cond;
};

const matchesWhere = (record, where = {}) => {
  if (!where || !record) return true;
  for (const [key, val] of Object.entries(where)) {
    if (val === undefined) continue;
    if (key === 'OR') {
      if (!Array.isArray(val) || !val.some((sub) => matchesWhere(record, sub))) return false;
      continue;
    }
    if (key === 'AND') {
      if (!Array.isArray(val) || !val.every((sub) => matchesWhere(record, sub))) return false;
      continue;
    }
    if (key === 'NOT') {
      if (matchesWhere(record, val)) return false;
      continue;
    }
    if (!matchesCondition(record[key], val)) return false;
  }
  return true;
};

function createMemoryDb() {
  let seqCounter = 1000;
  const nextId = (prefix = 'id') => `${prefix}_${++seqCounter}`;

  const tables = {
    platformUser: [],
    platformSetting: [],
    platformAuditLog: [],
    subscriptionPlan: [],
    subscriptionCoupon: [],
    platformCoupon: [],
    subscriptionPayment: [],
    featureModule: [],
    subscription: [],
    subscriptionInvoice: [],
    tenant: [],
    tenantSetting: [],
    tenantRole: [],
    tenantMembership: [],
    user: [],
    store: [],
    branchInvoiceSettings: [],
    invoiceSequence: [],
    goldRate: [],
    schemeGoldRate: [],
    diamondRate: [],
    category: [],
    product: [],
    productMetal: [],
    productStone: [],
    inventoryBalance: [],
    stockMovement: [],
    stockTransfer: [],
    stockTransferItem: [],
    audit: [],
    vendor: [],
    purchaseOrder: [],
    purchaseOrderItem: [],
    vendorLedger: [],
    pOSOrder: [],
    pOSOrderItem: [],
    scheme: [],
    schemeInstallment: [],
    schemeActivityLog: [],
    creditMemo: [],
    goldBarSale: [],
    imitationSale: [],
    repair: [],
    address: [],
    order: [],
    orderItem: [],
    invoice: [],
    expense: [],
    cashbook: [],
    accountingEntry: [],
    customerLedger: [],
    pOSOrderReturn: [],
    pOSOrderReturnItem: [],
    purchaseReturn: [],
    purchaseReturnItem: [],
    stockAudit: [],
    stockAuditItem: [],
    karigar: [],
    designMaster: [],
    manufacturingOrder: [],
    manufacturingMaterialLog: [],
    chartOfAccount: [],
    fiscalPeriod: [],
    journalVoucher: [],
    looseStoneParcel: [],
    rawMetalStock: [],
    tagPrintLog: [],
    showroomCounter: [],
    counterSession: [],
    metalAccount: [],
    metalAccountTransaction: [],
    bankStatementEntry: [],
    customerAppointment: [],
    customerComplaint: [],
    userSession: [],
    supportTicket: [],
    backupLog: [],
    hallmarkBatch: [],
    hallmarkItem: [],
    showroomMemo: [],
    showroomMemoItem: [],
    giftVoucher: [],
    wholesaleDealer: [],
    metalRateContract: [],
    employeeAttendance: [],
    employeeLeave: [],
    payrollRun: [],
    salesTarget: [],
    taxWithholdingEntry: [],
    goldMetalLoan: [],
    banner: [],
    contact: [],
    coupon: [],
    review: [],
    customOrder: [],
    notification: [],
    wishlist: []
  };

  const applyNestedInclude = (tableName, row) => {
    if (!row) return null;
    const out = { ...row };
    if (tableName === 'tenant') {
      out.settings = tables.tenantSetting.find((s) => s.tenantId === row.id) || null;
      out.subscription = tables.subscription.find((s) => s.tenantId === row.id) || null;
      if (out.subscription) {
        out.subscription = {
          ...out.subscription,
          plan: tables.subscriptionPlan.find((p) => p.id === out.subscription.planId) || null
        };
      }
      out.stores = tables.store.filter((s) => s.tenantId === row.id);
      out.branches = out.stores.map((s) => ({
        ...s,
        invoiceSettings: tables.branchInvoiceSettings.find((inv) => inv.storeId === s.id) || null
      }));
      out.subscriptionInvoices = tables.subscriptionInvoice.filter((i) => i.tenantId === row.id);
      out.memberships = tables.tenantMembership.filter((m) => m.tenantId === row.id);
      out._count = {
        stores: out.stores.length,
        memberships: out.memberships.length,
        posOrders: tables.pOSOrder.filter((o) => o.tenantId === row.id).length,
        schemes: tables.scheme.filter((s) => s.tenantId === row.id).length
      };
    } else if (tableName === 'subscription') {
      out.plan = tables.subscriptionPlan.find((p) => p.id === row.planId) || null;
      out.tenant = tables.tenant.find((t) => t.id === row.tenantId) || null;
      out.invoices = tables.subscriptionInvoice.filter((i) => i.subscriptionId === row.id);
    } else if (tableName === 'store') {
      out.invoiceSettings = tables.branchInvoiceSettings.find((s) => s.storeId === row.id) || null;
      out.manager = row.managerId ? tables.user.find((u) => u.id === row.managerId) || null : null;
      out.tenant = tables.tenant.find((t) => t.id === row.tenantId) || null;
    } else if (tableName === 'tenantMembership') {
      out.user = tables.user.find((u) => u.id === row.userId) || null;
      out.tenant = tables.tenant.find((t) => t.id === row.tenantId) || null;
      out.tenantRole = row.tenantRoleId
        ? tables.tenantRole.find((r) => r.id === row.tenantRoleId) || null
        : null;
    } else if (tableName === 'user') {
      out.tenant = row.tenantId ? tables.tenant.find((t) => t.id === row.tenantId) || null : null;
      out.memberships = tables.tenantMembership
        .filter((m) => m.userId === row.id)
        .map((m) => ({
          ...m,
          tenant: tables.tenant.find((t) => t.id === m.tenantId) || null
        }));
    } else if (tableName === 'product') {
      out.category = row.categoryId ? tables.category.find((c) => c.id === row.categoryId) || null : null;
      out.inventoryBalances = tables.inventoryBalance.filter((b) => b.productId === row.id);
      out.metalDetails = row.metalDetails || tables.productMetal.find((m) => m.productId === row.id) || null;
      out.stoneDetails = row.stoneDetails || tables.productStone.filter((s) => s.productId === row.id);
      out.images = row.images || [];
    } else if (tableName === 'scheme') {
      out.customer = tables.user.find((u) => u.id === row.customerId) || null;
      out.installments = tables.schemeInstallment
        .filter((i) => i.schemeId === row.id)
        .map((i) => ({
          ...i,
          collectedBy: tables.user.find((u) => u.id === i.collectedById) || null
        }));
      out.activityLogs = tables.schemeActivityLog
        .filter((l) => l.schemeId === row.id)
        .map((l) => ({
          ...l,
          performedBy: tables.user.find((u) => u.id === l.performedById) || null
        }));
    } else if (tableName === 'pOSOrder') {
      out.customer = row.customerId ? tables.user.find((u) => u.id === row.customerId) || null : null;
      out.staff = row.staffId ? tables.user.find((u) => u.id === row.staffId) || null : null;
      out.store = applyNestedInclude('store', tables.store.find((s) => s.id === row.storeId) || null);
      out.returns = tables.pOSOrderReturn.filter((r) => r.posOrderId === row.id);
      out.items = tables.pOSOrderItem
        .filter((it) => it.posOrderId === row.id)
        .map((it) => ({
          ...it,
          product: applyNestedInclude('product', tables.product.find((p) => p.id === it.productId) || null)
        }));
    } else if (tableName === 'pOSOrderReturn') {
      out.posOrder = tables.pOSOrder.find((o) => o.id === row.posOrderId) || null;
      out.items = tables.pOSOrderReturnItem.filter((it) => it.posOrderReturnId === row.id);
    } else if (tableName === 'purchaseReturn') {
      out.vendor = tables.vendor.find((v) => v.id === row.vendorId) || null;
      out.purchaseOrder = tables.purchaseOrder.find((p) => p.id === row.purchaseOrderId) || null;
      out.items = tables.purchaseReturnItem.filter((it) => it.purchaseReturnId === row.id);
    } else if (tableName === 'stockAudit') {
      out.items = tables.stockAuditItem.filter((it) => it.stockAuditId === row.id);
    } else if (tableName === 'manufacturingOrder') {
      out.karigar = tables.karigar.find((k) => k.id === row.karigarId) || null;
      out.logs = tables.manufacturingMaterialLog.filter((l) => l.manufacturingOrderId === row.id);
    } else if (tableName === 'creditMemo') {
      out.customer = row.customerId ? tables.user.find((u) => u.id === row.customerId) || null : null;
    } else if (tableName === 'purchaseOrder') {
      out.vendor = tables.vendor.find((v) => v.id === row.vendorId) || null;
      out.store = applyNestedInclude('store', tables.store.find((s) => s.id === row.storeId) || null);
      out.items = tables.purchaseOrderItem
        .filter((it) => it.purchaseOrderId === row.id)
        .map((it) => ({
          ...it,
          product: it.productId ? applyNestedInclude('product', tables.product.find((p) => p.id === it.productId) || null) : null
        }));
    } else if (tableName === 'stockTransfer') {
      out.fromStore = tables.store.find((s) => s.id === row.fromStoreId) || null;
      out.toStore = tables.store.find((s) => s.id === row.toStoreId) || null;
      out.items = tables.stockTransferItem
        .filter((it) => (it.stockTransferId || it.transferId) === row.id)
        .map((it) => ({
          ...it,
          product: applyNestedInclude('product', tables.product.find((p) => p.id === it.productId) || null)
        }));
    } else if (tableName === 'subscriptionPayment') {
      out.invoice = tables.subscriptionInvoice.find((i) => i.id === row.subscriptionInvoiceId) || null;
      out.tenant = tables.tenant.find((t) => t.id === row.tenantId) || null;
    } else if (tableName === 'metalAccount') {
      out.transactions = tables.metalAccountTransaction.filter((t) => t.metalAccountId === row.id);
    } else if (tableName === 'supportTicket') {
      out.tenant = tables.tenant.find((t) => t.id === row.tenantId) || null;
    } else if (tableName === 'pOSOrderItem') {
      out.product = applyNestedInclude('product', tables.product.find((p) => p.id === row.productId) || null);
    } else if (tableName === 'hallmarkBatch') {
      out.items = tables.hallmarkItem.filter((i) => i.batchId === row.id);
    } else if (tableName === 'showroomMemo') {
      out.items = tables.showroomMemoItem.filter((i) => i.memoId === row.id);
    } else if (tableName === 'order') {
      out.user = tables.user.find((u) => u.id === row.userId) || null;
      out.items = tables.orderItem
        .filter((it) => it.orderId === row.id)
        .map((it) => ({
          ...it,
          product: applyNestedInclude('product', tables.product.find((p) => p.id === it.productId) || null)
        }));
    } else if (tableName === 'review') {
      out.user = row.userId ? tables.user.find((u) => u.id === row.userId) || null : null;
      out.product = row.productId ? tables.product.find((p) => p.id === row.productId) || null : null;
    } else if (tableName === 'customOrder') {
      out.customer = row.customerId ? tables.user.find((u) => u.id === row.customerId) || null : null;
    } else if (tableName === 'invoice') {
      out.store = applyNestedInclude('store', tables.store.find((s) => s.id === row.storeId) || null);
      out.posOrder = row.posOrderId ? applyNestedInclude('pOSOrder', tables.pOSOrder.find((p) => p.id === row.posOrderId) || null) : null;
      out.order = row.orderId ? applyNestedInclude('order', tables.order.find((o) => o.id === row.orderId) || null) : null;
    }
    return out;
  };

  const sortRows = (rows, orderBy) => {
    if (!orderBy) return rows;
    const list = [...rows];
    const specs = Array.isArray(orderBy) ? orderBy : [orderBy];
    list.sort((a, b) => {
      for (const spec of specs) {
        const [field, dir] = Object.entries(spec)[0];
        const va = a[field] instanceof Date ? a[field].getTime() : a[field];
        const vb = b[field] instanceof Date ? b[field].getTime() : b[field];
        if (va === vb) continue;
        if (va == null) return 1;
        if (vb == null) return -1;
        const cmp = va > vb ? 1 : -1;
        return dir === 'desc' ? -cmp : cmp;
      }
      return 0;
    });
    return list;
  };

  const makeModel = (name) => ({
    findMany: async ({ where, orderBy, skip, take } = {}) => {
      let rows = tables[name].map((r) => applyNestedInclude(name, r)).filter((r) => matchesWhere(r, where));
      rows = sortRows(rows, orderBy);
      if (skip) rows = rows.slice(skip);
      if (take !== undefined) rows = rows.slice(0, take);
      return rows;
    },
    findFirst: async ({ where, orderBy } = {}) => {
      let rows = tables[name].map((r) => applyNestedInclude(name, r)).filter((r) => matchesWhere(r, where));
      rows = sortRows(rows, orderBy);
      return rows[0] || null;
    },
    findUnique: async ({ where } = {}) => {
      let row = null;
      if (where?.id) row = tables[name].find((r) => r.id === where.id);
      else if (where?.tenantId) row = tables[name].find((r) => r.tenantId === where.tenantId);
      else if (where?.storeId) row = tables[name].find((r) => r.storeId === where.storeId);
      else if (where?.code) row = tables[name].find((r) => r.code === where.code);
      else if (where?.email) row = tables[name].find((r) => r.email === where.email);
      else if (where?.phone) row = tables[name].find((r) => r.phone === where.phone);
      else if (where?.orderNumber) row = tables[name].find((r) => r.orderNumber === where.orderNumber);
      else if (where?.tenantId_userId) {
        const k = where.tenantId_userId;
        row = tables[name].find((r) => r.tenantId === k.tenantId && r.userId === k.userId);
      } else if (where?.tenantId_code) {
        const k = where.tenantId_code;
        row = tables[name].find((r) => r.tenantId === k.tenantId && r.code === k.code);
      } else if (where?.productId_storeId) {
        const k = where.productId_storeId;
        row = tables[name].find((r) => r.productId === k.productId && r.storeId === k.storeId);
      } else if (where?.tenantId_storeId_docType_financialYear) {
        const k = where.tenantId_storeId_docType_financialYear;
        row = tables[name].find(
          (r) =>
            r.tenantId === k.tenantId &&
            r.storeId === k.storeId &&
            r.docType === k.docType &&
            r.financialYear === k.financialYear
        );
      } else {
        row = tables[name].find((r) => matchesWhere(r, where));
      }
      return row ? applyNestedInclude(name, row) : null;
    },
    count: async ({ where } = {}) => tables[name].filter((r) => matchesWhere(r, where)).length,
    groupBy: async ({ by = [], where, _sum, _count } = {}) => {
      const rows = tables[name].filter((r) => matchesWhere(r, where));
      const groups = new Map();
      for (const r of rows) {
        const keyObj = {};
        for (const f of by) keyObj[f] = r[f];
        const keyStr = JSON.stringify(keyObj);
        if (!groups.has(keyStr)) groups.set(keyStr, { ...keyObj, _rows: [] });
        groups.get(keyStr)._rows.push(r);
      }
      return Array.from(groups.values()).map((g) => {
        const out = {};
        for (const f of by) out[f] = g[f];
        if (_sum) {
          out._sum = {};
          for (const k of Object.keys(_sum)) {
            out._sum[k] = g._rows.reduce((acc, r) => acc + Number(r[k] || 0), 0);
          }
        }
        if (_count) {
          out._count = {};
          for (const k of Object.keys(_count)) out._count[k] = g._rows.length;
        }
        return out;
      });
    },
    aggregate: async ({ where, _sum, _avg, _count } = {}) => {
      const rows = tables[name].filter((r) => matchesWhere(r, where));
      const sum = {};
      const avg = {};
      const count = _count && typeof _count === 'object' ? {} : rows.length;
      if (_sum) {
        for (const key of Object.keys(_sum)) {
          sum[key] = rows.reduce((acc, r) => acc + Number(r[key] || 0), 0);
        }
      }
      if (_avg) {
        for (const key of Object.keys(_avg)) {
          avg[key] = rows.length > 0 ? rows.reduce((acc, r) => acc + Number(r[key] || 0), 0) / rows.length : null;
        }
      }
      if (_count && typeof _count === 'object') {
        for (const key of Object.keys(_count)) {
          count[key] = rows.length;
        }
      }
      return { _sum: sum, _avg: avg, _count: count };
    },
    create: async ({ data } = {}) => {
      const now = new Date();
      const row = {
        id: data.id || nextId(name),
        createdAt: data.createdAt || now,
        updatedAt: now,
        ...(name === 'store' ? { isActive: true, status: 'active' } : {}),
        ...(name === 'user' ? { deletedAt: null, isActive: true, loginAttempts: 0 } : {}),
        ...(name === 'scheme' ? { totalPaid: 0, accumulatedGrams: 0, redeemedGrams: 0 } : {}),
        ...(name === 'accountingEntry' && !data.entryDate ? { entryDate: now } : {}),
        ...(name === 'vendor' ? { isActive: true, outstandingBalance: 0, advanceBalance: 0 } : {}),
        ...(name === 'karigar' ? { metalBalanceGrams: 0, labourBalance: 0, isActive: true } : {}),
        ...(name === 'designMaster' ? { isActive: true } : {}),
        ...(name === 'wholesaleDealer' ? { isActive: true, outstandingInr: 0, outstandingFineGrams: 0 } : {}),
        ...clone(data)
      };

      // Handle nested relational writes cleanly
      if (name === 'store' && data.invoiceSettings?.create) {
        const inv = {
          id: nextId('branchInvoiceSettings'),
          storeId: row.id,
          createdAt: now,
          updatedAt: now,
          ...clone(data.invoiceSettings.create)
        };
        tables.branchInvoiceSettings.push(inv);
        delete row.invoiceSettings;
      }
      if (name === 'purchaseOrder' && Array.isArray(data.items?.create)) {
        for (const item of data.items.create) {
          tables.purchaseOrderItem.push({
            id: nextId('purchaseOrderItem'),
            purchaseOrderId: row.id,
            ...clone(item)
          });
        }
        delete row.items;
      }
      if (name === 'pOSOrderReturn' && Array.isArray(data.items?.create)) {
        for (const item of data.items.create) {
          tables.pOSOrderReturnItem.push({
            id: nextId('pOSOrderReturnItem'),
            posOrderReturnId: row.id,
            ...clone(item)
          });
        }
        delete row.items;
      }
      if (name === 'purchaseReturn' && Array.isArray(data.items?.create)) {
        for (const item of data.items.create) {
          tables.purchaseReturnItem.push({
            id: nextId('purchaseReturnItem'),
            purchaseReturnId: row.id,
            ...clone(item)
          });
        }
        delete row.items;
      }
      if (name === 'stockAudit' && Array.isArray(data.items?.create)) {
        for (const item of data.items.create) {
          tables.stockAuditItem.push({
            id: nextId('stockAuditItem'),
            stockAuditId: row.id,
            ...clone(item)
          });
        }
        delete row.items;
      }
      if (name === 'hallmarkBatch' && Array.isArray(data.items?.create)) {
        for (const item of data.items.create) {
          tables.hallmarkItem.push({
            id: nextId('hallmarkItem'),
            batchId: row.id,
            ...clone(item)
          });
        }
        delete row.items;
      }
      if (name === 'showroomMemo' && Array.isArray(data.items?.create)) {
        for (const item of data.items.create) {
          tables.showroomMemoItem.push({
            id: nextId('showroomMemoItem'),
            memoId: row.id,
            ...clone(item)
          });
        }
        delete row.items;
      }
      if (name === 'stockTransfer' && Array.isArray(data.items?.create)) {
        for (const item of data.items.create) {
          tables.stockTransferItem.push({
            id: nextId('stockTransferItem'),
            transferId: row.id,
            ...clone(item)
          });
        }
        delete row.items;
      }
      if (name === 'pOSOrder' && Array.isArray(data.items?.create)) {
        for (const item of data.items.create) {
          tables.pOSOrderItem.push({
            id: nextId('pOSOrderItem'),
            posOrderId: row.id,
            ...clone(item)
          });
        }
        delete row.items;
      }
      if (name === 'order' && Array.isArray(data.items?.create)) {
        for (const item of data.items.create) {
          tables.orderItem.push({
            id: nextId('orderItem'),
            orderId: row.id,
            ...clone(item)
          });
        }
        delete row.items;
      }
      if (name === 'product') {
        if (data.metalDetails?.create) {
          const md = { id: nextId('productMetal'), productId: row.id, ...clone(data.metalDetails.create) };
          tables.productMetal.push(md);
          row.metalDetails = md;
        }
        if (Array.isArray(data.stoneDetails?.create)) {
          row.stoneDetails = data.stoneDetails.create.map((s) => {
            const sd = { id: nextId('productStone'), productId: row.id, ...clone(s) };
            tables.productStone.push(sd);
            return sd;
          });
        }
      }

      tables[name].push(row);
      return applyNestedInclude(name, row);
    },
    createMany: async ({ data } = {}) => {
      const rows = Array.isArray(data) ? data : [];
      for (const item of rows) {
        await makeModel(name).create({ data: item });
      }
      return { count: rows.length };
    },
    update: async ({ where, data } = {}) => {
      const idx = tables[name].findIndex((r) => matchesWhere(r, where));
      if (idx === -1) throw new Error(`${name} record not found for update`);
      const target = tables[name][idx];
      const next = { ...target, updatedAt: new Date() };

      for (const [k, v] of Object.entries(data || {})) {
        if (v && typeof v === 'object' && 'increment' in v) {
          next[k] = Number(next[k] || 0) + Number(v.increment);
        } else if (v && typeof v === 'object' && 'decrement' in v) {
          next[k] = Number(next[k] || 0) - Number(v.decrement);
        } else if (k === 'metalDetails' && v?.update) {
          const mdIdx = tables.productMetal.findIndex((m) => m.productId === target.id);
          if (mdIdx !== -1) tables.productMetal[mdIdx] = { ...tables.productMetal[mdIdx], ...v.update };
        } else if (k === 'stoneDetails' && Array.isArray(v?.update)) {
          for (const upd of v.update) {
            const sdIdx = tables.productStone.findIndex((s) => s.id === upd.where.id);
            if (sdIdx !== -1) tables.productStone[sdIdx] = { ...tables.productStone[sdIdx], ...upd.data };
          }
        } else {
          next[k] = clone(v);
        }
      }

      tables[name][idx] = next;
      return applyNestedInclude(name, next);
    },
    updateMany: async ({ where, data } = {}) => {
      let count = 0;
      tables[name] = tables[name].map((r) => {
        if (matchesWhere(r, where)) {
          count += 1;
          const next = { ...r, updatedAt: new Date() };
          for (const [k, v] of Object.entries(data || {})) {
            if (v && typeof v === 'object' && 'increment' in v) {
              next[k] = Number(next[k] || 0) + Number(v.increment);
            } else if (v && typeof v === 'object' && 'decrement' in v) {
              next[k] = Number(next[k] || 0) - Number(v.decrement);
            } else {
              next[k] = clone(v);
            }
          }
          return next;
        }
        return r;
      });
      return { count };
    },
    upsert: async ({ where, update, create } = {}) => {
      let existing = null;
      if (where?.storeId) existing = tables[name].find((r) => r.storeId === where.storeId);
      else if (where?.tenantId_userId) {
        const k = where.tenantId_userId;
        existing = tables[name].find((r) => r.tenantId === k.tenantId && r.userId === k.userId);
      } else if (where?.tenantId_storeId_metalType_purity) {
        const k = where.tenantId_storeId_metalType_purity;
        existing = tables[name].find(
          (r) =>
            r.tenantId === k.tenantId &&
            r.storeId === k.storeId &&
            r.metalType === k.metalType &&
            r.purity === k.purity
        );
      } else if (where?.productId_storeId) {
        const k = where.productId_storeId;
        existing = tables[name].find((r) => r.productId === k.productId && r.storeId === k.storeId);
      } else if (where?.tenantId_storeId_docType_financialYear) {
        const k = where.tenantId_storeId_docType_financialYear;
        existing = tables[name].find(
          (r) =>
            r.tenantId === k.tenantId &&
            r.storeId === k.storeId &&
            r.docType === k.docType &&
            r.financialYear === k.financialYear
        );
      } else if (where?.storeId_productId) {
        const k = where.storeId_productId;
        existing = tables[name].find((r) => r.storeId === k.storeId && r.productId === k.productId);
      } else {
        existing = tables[name].find((r) => matchesWhere(r, where));
      }

      if (existing) {
        return await makeModel(name).update({ where: { id: existing.id }, data: update });
      }
      return await makeModel(name).create({ data: create });
    },
    delete: async ({ where } = {}) => {
      const idx = tables[name].findIndex((r) => matchesWhere(r, where));
      if (idx === -1) return null;
      const [removed] = tables[name].splice(idx, 1);
      return removed;
    },
    deleteMany: async ({ where } = {}) => {
      const before = tables[name].length;
      tables[name] = tables[name].filter((r) => !matchesWhere(r, where));
      return { count: before - tables[name].length };
    }
  });

  const prisma = {
    tables,
    reset: () => {
      for (const k of Object.keys(tables)) tables[k] = [];
      seqCounter = 1000;
    },
    $executeRaw: async () => 0,
    $transaction: async (fnOrArray) => {
      if (Array.isArray(fnOrArray)) return Promise.all(fnOrArray);
      return await fnOrArray(prisma);
    }
  };

  for (const name of Object.keys(tables)) {
    prisma[name] = makeModel(name);
  }

  return prisma;
}

function createMemoryCache() {
  const store = new Map();
  return {
    store,
    reset: () => store.clear(),
    get: async (key) => {
      const entry = store.get(key);
      if (!entry) return null;
      if (entry.expiresAt && Date.now() > entry.expiresAt) {
        store.delete(key);
        return null;
      }
      return entry.value;
    },
    set: async (key, value, ttlSeconds = 3600) => {
      store.set(key, {
        value,
        expiresAt: ttlSeconds ? Date.now() + ttlSeconds * 1000 : null
      });
      return true;
    },
    del: async (key) => store.delete(key),
    delPattern: async (pattern) => {
      const prefix = String(pattern || '').replace('*', '');
      for (const key of store.keys()) {
        if (key.startsWith(prefix)) store.delete(key);
      }
    },
    incr: async (key) => {
      const cur = Number((await store.get(key)?.value) || 0) + 1;
      store.set(key, { value: cur, expiresAt: Date.now() + 600000 });
      return cur;
    }
  };
}

function installTestHarness() {
  process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || 'test-access-secret-key';
  process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-refresh-secret-key';
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-key';
  process.env.NODE_ENV = 'test';

  const prisma = createMemoryDb();
  const cacheHelper = createMemoryCache();
  const razorpayOrders = [];
  let razorpayEnabled = false;
  let razorpayWebhookSecret = 'test_webhook_secret';

  const backendRoot = path.resolve(__dirname, '..', '..');
  const origLoad = Module._load;

  Module._load = function (request, parent, isMain) {
    // 1. Third-party packages absent in offline sandbox
    if (request === '@prisma/client') {
      return {
        Prisma: {
          Decimal: MockDecimal,
          sql: (strings, ...vals) => ({ strings, vals })
        },
        PrismaClient: function () {
          return prisma;
        }
      };
    }
    if (request === 'bcryptjs') {
      return {
        genSalt: async () => 'salt',
        hash: async (pw) => `hashed:${pw}`,
        compare: async (pw, hash) => hash === `hashed:${pw}` || hash === pw
      };
    }
    if (request === 'jsonwebtoken') {
      return {
        sign: (payload, secret) => {
          const b64 = Buffer.from(JSON.stringify({ payload, sig: crypto.createHmac('sha256', String(secret)).update(JSON.stringify(payload)).digest('hex') })).toString('base64url');
          return `tok.${b64}.sig`;
        },
        verify: (token, secret) => {
          const [, b64] = String(token).split('.');
          const parsed = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8'));
          const expected = crypto.createHmac('sha256', String(secret)).update(JSON.stringify(parsed.payload)).digest('hex');
          if (parsed.sig !== expected) throw new Error('Invalid token signature');
          return parsed.payload;
        },
        decode: (token) => {
          const [, b64] = String(token).split('.');
          return JSON.parse(Buffer.from(b64, 'base64url').toString('utf8')).payload;
        }
      };
    }
    if (request === 'bull') {
      return class MockBullQueue {
        constructor() { }
        async add() { return { id: 'mock-job-1' }; }
        process() { }
        on() { }
      };
    }
    if (request === 'nodemailer' || request === 'playwright' || request === 'ejs') {
      return {
        renderFile: async () => '<html><body>Mock Invoice</body></html>',
        chromium: { launch: async () => ({ newContext: async () => ({ newPage: async () => ({ setContent: async () => { }, pdf: async () => Buffer.from('%PDF-1.4') }) }), close: async () => { } }) },
        createTransport: () => ({ sendMail: async () => ({ messageId: 'mock' }) })
      };
    }

    // 2. Intercept workspace config/infra modules
    if (parent && parent.filename) {
      const resolved = Module._resolveFilename(request, parent, isMain);
      if (resolved === path.join(backendRoot, 'config', 'prisma.js')) {
        return prisma;
      }
      if (resolved === path.join(backendRoot, 'config', 'index.js')) {
        return { cacheHelper, prisma };
      }
      if (resolved === path.join(backendRoot, 'utils', 'logger.js')) {
        return { info: () => { }, warn: () => { }, error: () => { }, debug: () => { } };
      }
      if (resolved === path.join(backendRoot, 'jobs', 'email.job.js')) {
        return {
          sendEmail: async () => ({ queued: true })
        };
      }
      if (resolved === path.join(backendRoot, 'utils', 'schemePdfGenerator.js')) {
        return { generateSchemePassbookPdf: async () => Buffer.from('%PDF') };
      }
      if (resolved === path.join(backendRoot, 'config', 's3.js')) {
        let imgSeq = 0;
        return {
          uploadImage: async (filePath, folder = 'jewelry') => ({
            url: `https://cdn.example.test/${folder}/img-${++imgSeq}.jpg`,
            public_id: `${folder}/img-${imgSeq}`
          }),
          uploadMultipleImages: async (files, folder = 'jewelry') =>
            (files || []).map(() => ({
              url: `https://cdn.example.test/${folder}/img-${++imgSeq}.jpg`,
              public_id: `${folder}/img-${imgSeq}`
            })),
          deleteImage: async () => ({ result: 'ok' }),
          deleteMultipleImages: async () => ({ result: 'ok' })
        };
      }
      if (resolved === path.join(backendRoot, 'config', 'razorpay.js')) {
        return {
          createRazorpayOrder: async (amount, currency, receipt, notes) => {
            if (!razorpayEnabled) {
              throw new Error('Razorpay payment gateway is not configured');
            }
            const ord = { id: `order_live_${razorpayOrders.length + 1}`, amount: Math.round(amount * 100), currency, receipt, notes };
            razorpayOrders.push(ord);
            return ord;
          },
          fetchPayment: async (id) => ({ id, status: 'captured' }),
          verifyWebhookSignature: (rawBody, signature, secret) => {
            const activeSecret = secret || process.env.RAZORPAY_WEBHOOK_SECRET || razorpayWebhookSecret;
            if (!activeSecret || !signature) return false;
            const expected = crypto.createHmac('sha256', activeSecret).update(rawBody).digest('hex');
            return expected === signature;
          }
        };
      }
    }

    return origLoad.apply(this, arguments);
  };

  return {
    prisma,
    cacheHelper,
    MockDecimal,
    setRazorpayMode: ({ enabled = false, secret = 'rzp_test_secret' } = {}) => {
      razorpayEnabled = enabled;
      if (enabled) {
        process.env.RAZORPAY_KEY_SECRET = secret;
        razorpayWebhookSecret = secret;
      } else {
        delete process.env.RAZORPAY_KEY_SECRET;
      }
    },
    resetAll: () => {
      prisma.reset();
      cacheHelper.reset();
      razorpayOrders.length = 0;
    }
  };
}

module.exports = {
  installTestHarness,
  MockDecimal
};
