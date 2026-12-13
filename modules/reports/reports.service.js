const prisma = require('../../config/prisma');
const goldRateService = require('../gold-rate/gold-rate.service');
const { forEachChunk } = require('../../utils/pagination');
const { toPureGoldGrams } = require('../../utils/purityHelper');

const getGSTSummary = async (tenantId, storeId, startDate, endDate) => {
  const where = {
    tenantId,
    ...(storeId ? { storeId } : {}),
    status: { in: ['completed', 'partially_refunded', 'COMPLETED', 'PARTIALLY_REFUNDED'] }
  };

  const retWhere = {
    tenantId,
    ...(storeId ? { storeId } : {})
  };

  if (startDate || endDate) {
    where.createdAt = {};
    retWhere.createdAt = {};
    if (startDate) {
      where.createdAt.gte = new Date(startDate);
      retWhere.createdAt.gte = new Date(startDate);
    }
    if (endDate) {
      where.createdAt.lte = new Date(endDate);
      retWhere.createdAt.lte = new Date(endDate);
    }
  }

  const [summary, retSummary] = await Promise.all([
    prisma.pOSOrder.aggregate({
      where,
      _sum: {
        grandTotal: true,
        subTotal: true,
        taxTotal: true,
        cgstTotal: true,
        sgstTotal: true,
        igstTotal: true
      },
      _count: { id: true }
    }),
    prisma.pOSOrderReturn.aggregate({
      where: retWhere,
      _sum: {
        totalRefund: true,
        subTotalRefund: true,
        taxRefund: true,
        cgstRefund: true,
        sgstRefund: true,
        igstRefund: true
      }
    })
  ]);

  if (summary._count.id === 0) {
    return { totalSales: 0, totalTaxableAmount: 0, totalGST: 0, cgst: 0, sgst: 0, igst: 0, orderCount: 0 };
  }

  const grossSales = summary._sum.grandTotal ? Number(summary._sum.grandTotal) : 0;
  const grossTaxable = summary._sum.subTotal ? Number(summary._sum.subTotal) : 0;
  const grossGST = summary._sum.taxTotal ? Number(summary._sum.taxTotal) : 0;

  let grossCgst = summary._sum.cgstTotal ? Number(summary._sum.cgstTotal) : 0;
  let grossSgst = summary._sum.sgstTotal ? Number(summary._sum.sgstTotal) : 0;
  const grossIgst = summary._sum.igstTotal ? Number(summary._sum.igstTotal) : 0;

  if (grossCgst === 0 && grossSgst === 0 && grossIgst === 0 && grossGST > 0) {
    grossCgst = grossGST / 2;
    grossSgst = grossGST / 2;
  }

  const retTax = retSummary?._sum?.taxRefund ? Number(retSummary._sum.taxRefund) : 0;
  const retSales = retSummary?._sum?.totalRefund ? Number(retSummary._sum.totalRefund) : 0;
  const retTaxable = retSummary?._sum?.subTotalRefund ? Number(retSummary._sum.subTotalRefund) : 0;
  const retCgst = retSummary?._sum?.cgstRefund ? Number(retSummary._sum.cgstRefund) : 0;
  const retSgst = retSummary?._sum?.sgstRefund ? Number(retSummary._sum.sgstRefund) : 0;
  const retIgst = retSummary?._sum?.igstRefund ? Number(retSummary._sum.igstRefund) : 0;

  // Include non-POS taxable sales (GoldBarSale, ImitationSale, Online Order) in GST Summary
  const dateFilter = (startDate || endDate)
    ? { createdAt: { ...(startDate ? { gte: new Date(startDate) } : {}), ...(endDate ? { lte: new Date(endDate) } : {}) } }
    : {};
  const [gbAgg, imAgg, onlineAgg] = await Promise.all([
    prisma.goldBarSale
      ? prisma.goldBarSale.aggregate({
          where: { tenantId, ...(storeId ? { storeId } : {}), ...dateFilter },
          _sum: { grandTotal: true, gstAmount: true },
          _count: { id: true }
        })
      : { _sum: { grandTotal: 0, gstAmount: 0 }, _count: { id: 0 } },
    prisma.imitationSale
      ? prisma.imitationSale.aggregate({
          where: { tenantId, ...(storeId ? { storeId } : {}), ...dateFilter },
          _sum: { grandTotal: true, gstAmount: true },
          _count: { id: true }
        })
      : { _sum: { grandTotal: 0, gstAmount: 0 }, _count: { id: 0 } },
    prisma.order
      ? prisma.order.aggregate({
          where: { tenantId, ...(storeId ? { storeId } : {}), paymentStatus: { in: ['completed', 'COMPLETED'] }, ...dateFilter },
          _sum: { grandTotal: true, subTotal: true, taxTotal: true },
          _count: { id: true }
        })
      : { _sum: { grandTotal: 0, subTotal: 0, taxTotal: 0 }, _count: { id: 0 } }
  ]);

  const gbTotal = Number(gbAgg?._sum?.grandTotal || 0);
  const gbGst = Number(gbAgg?._sum?.gstAmount || 0);
  const imTotal = Number(imAgg?._sum?.grandTotal || 0);
  const imGst = Number(imAgg?._sum?.gstAmount || 0);
  const onTotal = Number(onlineAgg?._sum?.grandTotal || 0);
  const onTax = Number(onlineAgg?._sum?.taxTotal || 0);
  const onSub = Number(onlineAgg?._sum?.subTotal || (onTotal - onTax));

  const extraSales = gbTotal + imTotal + onTotal;
  const extraGst = gbGst + imGst + onTax;
  const extraTaxable = Math.max(0, gbTotal - gbGst) + Math.max(0, imTotal - imGst) + onSub;

  return {
    totalSales: Number((grossSales + extraSales - retSales).toFixed(2)),
    totalTaxableAmount: Number((grossTaxable + extraTaxable - retTaxable).toFixed(2)),
    totalGST: Number((grossGST + extraGst - retTax).toFixed(2)),
    cgst: Number(Math.max(0, grossCgst + extraGst / 2 - retCgst).toFixed(2)),
    sgst: Number(Math.max(0, grossSgst + extraGst / 2 - retSgst).toFixed(2)),
    igst: Number(Math.max(0, grossIgst - retIgst).toFixed(2)),
    creditNoteTaxReversed: retTax,
    orderCount: summary._count.id + (gbAgg?._count?.id || 0) + (imAgg?._count?.id || 0) + (onlineAgg?._count?.id || 0)
  };
};

/**
 * Indian GSTR-1 return data preparation (B2B, B2CL, B2CS, CDNR, HSN Summary)
 */
const getGSTR1Report = async (tenantId, storeId = null, startDate = null, endDate = null) => {
  const where = {
    tenantId,
    ...(storeId ? { storeId } : {}),
    status: { in: ['completed', 'partially_refunded', 'COMPLETED', 'PARTIALLY_REFUNDED'] }
  };
  const retWhere = { tenantId, ...(storeId ? { storeId } : {}) };
  if (startDate || endDate) {
    where.createdAt = {};
    retWhere.createdAt = {};
    if (startDate) {
      where.createdAt.gte = new Date(startDate);
      retWhere.createdAt.gte = new Date(startDate);
    }
    if (endDate) {
      where.createdAt.lte = new Date(endDate);
      retWhere.createdAt.lte = new Date(endDate);
    }
  }

  const returns = await prisma.pOSOrderReturn.findMany({
    where: retWhere,
    include: { posOrder: true },
    orderBy: { createdAt: 'asc' },
    take: 5000
  });

  const b2b = [];
  const b2cl = [];
  const b2cs = [];
  const hsnMap = new Map();

  await forEachChunk(
    prisma.pOSOrder,
    {
      where,
      include: { items: { include: { product: true } } },
      orderBy: { createdAt: 'asc' },
      batchSize: 500,
      maxBatches: 100
    },
    async (orders) => {
      for (const ord of orders) {
        const cgst = Number(ord.cgstTotal || (Number(ord.igstTotal || 0) === 0 ? Number(ord.taxTotal || 0) / 2 : 0));
        const sgst = Number(ord.sgstTotal || (Number(ord.igstTotal || 0) === 0 ? Number(ord.taxTotal || 0) / 2 : 0));
        const igst = Number(ord.igstTotal || 0);

        const row = {
          orderNumber: ord.orderNumber,
          date: ord.createdAt,
          customerGst: ord.customerGst || null,
          placeOfSupply: ord.placeOfSupplyStateCode || ord.businessSnapshot?.stateCode || '',
          taxableValue: Number(ord.subTotal || 0),
          cgst,
          sgst,
          igst,
          invoiceValue: Number(ord.grandTotal || 0)
        };

        if (ord.customerGst) b2b.push(row);
        else if (igst > 0 && Number(ord.grandTotal || 0) > 250000) b2cl.push(row);
        else b2cs.push(row);

        for (const item of ord.items || []) {
          const hsn = item.product?.hsnCode || '7113';
          if (!hsnMap.has(hsn)) {
            hsnMap.set(hsn, { hsnCode: hsn, quantity: 0, taxableValue: 0, taxAmount: 0, totalValue: 0 });
          }
          const bucket = hsnMap.get(hsn);
          const qty = Number(item.quantity || 1);
          const lineTotal = Number(item.totalPrice || 0);
          const lineTax = Number(item.taxAmount || 0);
          bucket.quantity += qty;
          bucket.taxableValue = Number((bucket.taxableValue + (lineTotal - lineTax)).toFixed(2));
          bucket.taxAmount = Number((bucket.taxAmount + lineTax).toFixed(2));
          bucket.totalValue = Number((bucket.totalValue + lineTotal).toFixed(2));
        }
      }
    }
  );

  const cdnr = returns.map((r) => ({
    creditNoteNumber: r.creditNoteNumber || r.returnNumber,
    originalInvoiceNumber: r.posOrder?.orderNumber || '',
    date: r.createdAt,
    taxableValue: Number(r.subTotalRefund || 0),
    cgst: Number(r.cgstRefund || 0),
    sgst: Number(r.sgstRefund || 0),
    igst: Number(r.igstRefund || 0),
    totalCreditValue: Number(r.totalRefund || 0)
  }));

  // Aggregate Bullion (7108), Imitation (7117), and Completed Online Orders into GSTR-1 B2CS & HSN
  const nonPosDate = (startDate || endDate)
    ? { createdAt: { ...(startDate ? { gte: new Date(startDate) } : {}), ...(endDate ? { lte: new Date(endDate) } : {}) } }
    : {};
  const [gbRows, imRows, onlineRows] = await Promise.all([
    prisma.goldBarSale ? prisma.goldBarSale.findMany({ where: { tenantId, ...(storeId ? { storeId } : {}), ...nonPosDate }, take: 2000 }) : [],
    prisma.imitationSale ? prisma.imitationSale.findMany({ where: { tenantId, ...(storeId ? { storeId } : {}), ...nonPosDate }, take: 2000 }) : [],
    prisma.order ? prisma.order.findMany({ where: { tenantId, ...(storeId ? { storeId } : {}), paymentStatus: { in: ['completed', 'COMPLETED'] }, ...nonPosDate }, take: 2000 }) : []
  ]);
  const addNonPosToGstr1 = (orderNumber, createdAt, invoiceVal, taxVal, hsnCode, qty = 1) => {
    const taxableVal = Number(Math.max(0, invoiceVal - taxVal).toFixed(2));
    b2cs.push({
      orderNumber,
      date: createdAt,
      customerGst: null,
      placeOfSupply: '',
      taxableValue: taxableVal,
      cgst: Number((taxVal / 2).toFixed(2)),
      sgst: Number((taxVal / 2).toFixed(2)),
      igst: 0,
      invoiceValue: Number(invoiceVal.toFixed(2))
    });
    if (!hsnMap.has(hsnCode)) hsnMap.set(hsnCode, { hsnCode, quantity: 0, taxableValue: 0, taxAmount: 0, totalValue: 0 });
    const b = hsnMap.get(hsnCode);
    b.quantity += Number(qty || 1);
    b.taxableValue = Number((b.taxableValue + taxableVal).toFixed(2));
    b.taxAmount = Number((b.taxAmount + taxVal).toFixed(2));
    b.totalValue = Number((b.totalValue + invoiceVal).toFixed(2));
  };
  for (const gb of gbRows) addNonPosToGstr1(gb.orderNumber, gb.createdAt, Number(gb.grandTotal || 0), Number(gb.gstAmount || 0), '7108', gb.quantity);
  for (const im of imRows) addNonPosToGstr1(im.orderNumber, im.createdAt, Number(im.grandTotal || 0), Number(im.gstAmount || 0), '7117', 1);
  for (const ord of onlineRows) addNonPosToGstr1(ord.orderNumber, ord.createdAt, Number(ord.grandTotal || 0), Number(ord.taxTotal || 0), '7113', 1);

  return {
    b2b,
    b2cl,
    b2cs,
    cdnr,
    hsnSummary: Array.from(hsnMap.values())
  };
};

/**
 * GSTR-3B Net Tax Payable Summary: Output Tax - Credit Notes - Purchase Input Tax Credit (1400_GST_INPUT)
 */
const getGSTR3BReport = async (tenantId, storeId = null, startDate = null, endDate = null) => {
  const gstSummary = await getGSTSummary(tenantId, storeId, startDate, endDate);

  const itcWhere = {
    tenantId,
    accountCode: '1400_GST_INPUT',
    ...(storeId ? { storeId } : {})
  };
  if (startDate || endDate) {
    itcWhere.entryDate = {};
    if (startDate) itcWhere.entryDate.gte = new Date(startDate);
    if (endDate) itcWhere.entryDate.lte = new Date(endDate);
  }

  let itcAccumulator = 0;
  await forEachChunk(
    prisma.accountingEntry,
    { where: itcWhere, batchSize: 1000, maxBatches: 100 },
    async (itcEntries) => {
      for (const e of itcEntries) {
        itcAccumulator += Number(e.debit || 0) - Number(e.credit || 0);
      }
    }
  );
  const totalItc = Number(itcAccumulator.toFixed(2));

  const totalOutput = Number(gstSummary.totalGST || 0);
  const netPayable = Number(Math.max(0, totalOutput - totalItc).toFixed(2));
  const carriedForwardItc = Number(Math.max(0, totalItc - totalOutput).toFixed(2));

  return {
    outwardTaxableSupplies: gstSummary.totalTaxableAmount,
    outputTax: {
      cgst: gstSummary.cgst,
      sgst: gstSummary.sgst,
      igst: gstSummary.igst,
      totalOutputGst: gstSummary.totalGST
    },
    eligibleItc: totalItc,
    carriedForwardItc,
    netGstPayable: netPayable
  };
};

const resolveBranchProductWhere = async (tenantId, storeId, baseWhere = {}) => {
  if (!storeId) return { tenantId, deletedAt: null, ...baseWhere };
  const [store, balances] = await Promise.all([
    prisma.store.findFirst({ where: { id: storeId, tenantId }, select: { shop_id: true } }),
    prisma.inventoryBalance.findMany({
      where: { tenantId, storeId, quantity: { gt: 0 } },
      select: { productId: true }
    })
  ]);
  const balIds = balances.map((b) => b.productId);
  const orClauses = [];
  if (store?.shop_id) orClauses.push({ shopId: store.shop_id });
  if (balIds.length > 0) orClauses.push({ id: { in: balIds } });
  return {
    tenantId,
    deletedAt: null,
    ...baseWhere,
    ...(orClauses.length > 0 ? { OR: orClauses } : { id: { in: [] } })
  };
};

/**
 * Stock Aging & Dead Stock Identification Report
 */
const getStockAgingReport = async (tenantId, storeId = null) => {
  const now = Date.now();
  const buckets = { '0_30d': [], '31_90d': [], '91_180d': [], '181_365d': [], '365_plus': [] };
  const productWhere = await resolveBranchProductWhere(tenantId, storeId, {
    status: { in: ['active', 'ACTIVE'] },
    stock: { gt: 0 }
  });

  await forEachChunk(
    prisma.product,
    {
      where: productWhere,
      include: { metalDetails: true },
      batchSize: 500,
      maxBatches: 100
    },
    async (products) => {
      for (const p of products) {
        const days = Math.floor((now - new Date(p.createdAt || now).getTime()) / 86400000);
        const entry = {
          id: p.id,
          name: p.name,
          sku: p.sku,
          huid: p.huid,
          stock: p.stock,
          daysInStock: days,
          costValue: Number((Number(p.purchasePrice || p.price || 0) * Number(p.stock || 1)).toFixed(2))
        };
        if (days <= 30) buckets['0_30d'].push(entry);
        else if (days <= 90) buckets['31_90d'].push(entry);
        else if (days <= 180) buckets['91_180d'].push(entry);
        else if (days <= 365) buckets['181_365d'].push(entry);
        else buckets['365_plus'].push(entry);
      }
    }
  );

  return {
    summary: Object.fromEntries(
      Object.entries(buckets).map(([k, list]) => [
        k,
        {
          count: list.length,
          totalValue: Number(list.reduce((s, x) => s + x.costValue, 0).toFixed(2))
        }
      ])
    ),
    deadStock: [...buckets['181_365d'], ...buckets['365_plus']]
  };
};

/**
 * Unified Customer Gold Purchase Statement (Profile, Purchases, Returns, Credit Memos, Schemes & Udhar Ledger)
 */
const getCustomerGoldStatement = async (tenantId, customerId) => {
  const [customer, posOrders, returns, creditMemos, schemes, ledgerEntries] = await Promise.all([
    prisma.user.findFirst({ where: { id: customerId, tenantId } }),
    prisma.pOSOrder.findMany({ where: { tenantId, customerId }, orderBy: { createdAt: 'desc' } }),
    prisma.pOSOrderReturn.findMany({
      where: { tenantId, posOrder: { customerId } },
      orderBy: { createdAt: 'desc' }
    }),
    prisma.creditMemo.findMany({ where: { tenantId, customerId }, orderBy: { createdAt: 'desc' } }),
    prisma.scheme.findMany({ where: { tenantId, customerId }, orderBy: { createdAt: 'desc' } }),
    prisma.customerLedger.findMany({ where: { tenantId, customerId }, orderBy: { createdAt: 'desc' } })
  ]);

  if (!customer) return null;

  return {
    customer: {
      id: customer.id,
      name: customer.name,
      phone: customer.phone,
      email: customer.email,
      panNumber: customer.panNumber,
      loyaltyPoints: customer.loyaltyPoints || 0,
      loyaltyTier: customer.loyaltyTier || 'Silver',
      outstandingBalance: Number(customer.outstandingBalance || 0)
    },
    totals: {
      totalSpent: Number(posOrders.reduce((s, o) => s + Number(o.grandTotal || 0), 0).toFixed(2)),
      totalReturns: Number(returns.reduce((s, r) => s + Number(r.totalRefund || 0), 0).toFixed(2)),
      activeCreditMemoBalance: Number(
        creditMemos.filter((m) => m.status === 'active').reduce((s, m) => s + Number(m.balance || 0), 0).toFixed(2)
      ),
      activeSchemeGoldGrams: Number(
        schemes.reduce((s, sc) => s + Number(sc.accumulatedGrams || 0) - Number(sc.redeemedGrams || 0), 0).toFixed(4)
      )
    },
    posOrders,
    returns,
    creditMemos,
    schemes,
    ledgerEntries
  };
};

const getStockValuation = async (tenantId, storeId = null, shopCode = null) => {
  const stockMap = {};
  await forEachChunk(
    prisma.product,
    {
      where: {
        tenantId,
        deletedAt: null,
        status: { in: ['active', 'ACTIVE'] },
        stock: { gt: 0 },
        ...(shopCode ? { shopId: shopCode } : {})
      },
      include: { metalDetails: true },
      batchSize: 500,
      maxBatches: 100
    },
    async (products) => {
      for (const product of products) {
        if (product.metalDetails) {
          const mt = String(product.metalDetails.metalType || '').toLowerCase();
          const pur = String(product.metalDetails.purity || '').toUpperCase();
          const key = `${mt}_${pur}`;
          if (!stockMap[key]) {
            stockMap[key] = {
              metalType: product.metalDetails.metalType,
              purity: product.metalDetails.purity,
              normMetal: mt,
              normPurity: pur,
              totalWeight: 0,
              itemCount: 0
            };
          }
          const qty = product.stock || 1;
          stockMap[key].totalWeight += Number(product.metalDetails.netWeight) * qty;
          stockMap[key].itemCount += qty;
        }
      }
    }
  );

  let liveRates = [];
  try {
    liveRates = await goldRateService.getCurrentRates(tenantId);
  } catch {
    console.warn('Could not fetch live rates for valuation');
  }

  let totalValuation = 0;
  const breakdown = Object.values(stockMap).map((item) => {
    const rateObj = liveRates.find(
      (r) => String(r.metal).toLowerCase() === item.normMetal && String(r.purity).toUpperCase() === item.normPurity
    );
    const currentRatePerGram = rateObj ? Number(rateObj.ratePerGram) : 0;
    const value = item.totalWeight * currentRatePerGram;
    totalValuation += value;

    return {
      metalType: item.metalType,
      purity: item.purity,
      totalWeight: item.totalWeight,
      itemCount: item.itemCount,
      currentRatePerGram,
      valuation: value
    };
  });

  return {
    totalValuation,
    breakdown
  };
};

const getCustomerDues = async (tenantId) => {
  return await prisma.user.findMany({
    where: {
      tenantId,
      deletedAt: null,
      outstandingBalance: { gt: 0 }
    },
    select: {
      id: true,
      name: true,
      phone: true,
      email: true,
      outstandingBalance: true,
      lastPaymentDate: true
    },
    orderBy: { outstandingBalance: 'desc' },
    take: 1000
  });
};

const getSalespersonCommissions = async (tenantId, storeId = null, startDate, endDate, commissionRatePercent = 1.5) => {
  const where = {
    tenantId,
    status: { not: 'cancelled' },
    ...(storeId ? { storeId } : {})
  };
  if (startDate || endDate) {
    where.createdAt = {};
    if (startDate) where.createdAt.gte = new Date(startDate);
    if (endDate) where.createdAt.lte = new Date(endDate);
  }

  const rate = Number(commissionRatePercent || 1.5) / 100;
  const byStaff = new Map();
  await forEachChunk(
    prisma.pOSOrder,
    {
      where,
      include: { staff: { select: { id: true, name: true, phone: true, role: true } } },
      batchSize: 500,
      maxBatches: 100
    },
    async (orders) => {
      for (const o of orders) {
        const staffId = o.staffId || 'unassigned';
        const cur = byStaff.get(staffId) || {
          staffId,
          staffName: o.staff?.name || 'Staff',
          ordersCount: 0,
          totalSales: 0,
          commissionAmount: 0
        };
        const gt = Number(o.grandTotal || 0);
        cur.ordersCount += 1;
        cur.totalSales = Number((cur.totalSales + gt).toFixed(2));
        cur.commissionAmount = Number((cur.totalSales * rate).toFixed(2));
        byStaff.set(staffId, cur);
      }
    }
  );

  return {
    commissionRatePercent: Number(commissionRatePercent || 1.5),
    staffCommissions: Array.from(byStaff.values()).sort((a, b) => b.totalSales - a.totalSales)
  };
};

/**
 * Dual Physical Weight vs 24K Fine-Gold Equivalent Reconciliation across Vault, Showcases, Karigars, Metal Bank & Contracts
 */
const getDualInventoryReconciliation = async (tenantId, storeId = null) => {
  const productSummary = {
    totalPieces: 0,
    grossWeightGrams: 0,
    netMetalWeightGrams: 0,
    fineGoldEquivalentGrams: 0,
    stoneWeightGrams: 0,
    byPurity: {}
  };

  const productWhere = await resolveBranchProductWhere(tenantId, storeId, { stock: { gt: 0 } });
  await forEachChunk(
    prisma.product,
    {
      where: productWhere,
      include: { metalDetails: true, stoneDetails: true },
      batchSize: 500,
      maxBatches: 100
    },
    async (products) => {
      for (const p of products) {
        const qty = Number(p.stock || 0);
        const gross = Number(p.metalDetails?.grossWeight || 0) * qty;
        const net = Number(p.metalDetails?.netWeight || 0) * qty;
        const purity = p.metalDetails?.purity || '22K';
        const fine = p.metalDetails?.fineWeight
          ? Number(p.metalDetails.fineWeight) * qty
          : toPureGoldGrams(net, purity);
        const stone = Number((p.stoneDetails || []).reduce((s, st) => s + Number(st.netWeight || 0), 0)) * qty;

        productSummary.totalPieces += qty;
        productSummary.grossWeightGrams += gross;
        productSummary.netMetalWeightGrams += net;
        productSummary.fineGoldEquivalentGrams += fine;
        productSummary.stoneWeightGrams += stone;

        if (!productSummary.byPurity[purity]) {
          productSummary.byPurity[purity] = { purity, netGrams: 0, fineGrams: 0, pieces: 0 };
        }
        productSummary.byPurity[purity].pieces += qty;
        productSummary.byPurity[purity].netGrams = Number((productSummary.byPurity[purity].netGrams + net).toFixed(3));
        productSummary.byPurity[purity].fineGrams = Number((productSummary.byPurity[purity].fineGrams + fine).toFixed(3));
      }
    }
  );

  const [rawStocks, karigars, metalAccounts, openContracts] = await Promise.all([
    prisma.rawMetalStock
      ? prisma.rawMetalStock.findMany({ where: { tenantId, ...(storeId ? { storeId } : {}) } })
      : [],
    prisma.karigar ? prisma.karigar.findMany({ where: { tenantId, isActive: true } }) : [],
    prisma.metalAccount ? prisma.metalAccount.findMany({ where: { tenantId } }) : [],
    prisma.metalRateContract
      ? prisma.metalRateContract.findMany({
          where: { tenantId, status: { in: ['open', 'partially_fixed'] } }
        })
      : []
  ]);

  let rawPhysicalGrams = 0;
  let rawFineGrams = 0;
  for (const r of rawStocks) {
    const wt = Number(r.balanceGrams || 0);
    rawPhysicalGrams += wt;
    rawFineGrams += toPureGoldGrams(wt, r.purity || '24K');
  }

  const karigarFineFloatGrams = karigars.reduce((s, k) => s + Number(k.metalBalanceGrams || 0), 0);
  const customerMetalLiability24K = metalAccounts.reduce(
    (s, a) => s + Number(a.balancePureGrams ?? a.balanceGrams ?? 0),
    0
  );

  let unfixedPurchaseLiabilityFineGrams = 0;
  let unfixedSaleReceivableFineGrams = 0;
  for (const c of openContracts) {
    const unfixed = Math.max(0, Number(c.fineGrams || 0) - Number(c.fixedGrams || 0));
    if (c.contractType === 'UNFIXED_PURCHASE') unfixedPurchaseLiabilityFineGrams += unfixed;
    if (c.contractType === 'UNFIXED_SALE') unfixedSaleReceivableFineGrams += unfixed;
  }

  const totalPhysicalInventoryGrams = Number((productSummary.netMetalWeightGrams + rawPhysicalGrams).toFixed(3));
  const totalFineGoldAssetsGrams = Number(
    (productSummary.fineGoldEquivalentGrams + rawFineGrams + karigarFineFloatGrams).toFixed(3)
  );
  const netShopFineGoldPositionGrams = Number(
    (
      totalFineGoldAssetsGrams -
      customerMetalLiability24K -
      unfixedPurchaseLiabilityFineGrams +
      unfixedSaleReceivableFineGrams
    ).toFixed(3)
  );

  return {
    physicalInventory: {
      finishedPieces: productSummary.totalPieces,
      finishedGrossWeightGrams: Number(productSummary.grossWeightGrams.toFixed(3)),
      finishedNetMetalWeightGrams: Number(productSummary.netMetalWeightGrams.toFixed(3)),
      stoneWeightGrams: Number(productSummary.stoneWeightGrams.toFixed(3)),
      rawMetalBalanceGrams: Number(rawPhysicalGrams.toFixed(3)),
      totalPhysicalMetalGrams: totalPhysicalInventoryGrams,
      purityBreakdown: Object.values(productSummary.byPurity)
    },
    fineGoldLedger24K: {
      finishedGoodsFineGrams: Number(productSummary.fineGoldEquivalentGrams.toFixed(3)),
      rawVaultFineGrams: Number(rawFineGrams.toFixed(3)),
      karigarWorkshopFloatFineGrams: Number(karigarFineFloatGrams.toFixed(3)),
      totalFineGoldAssetsGrams,
      customerMetalBankLiabilityGrams: Number(customerMetalLiability24K.toFixed(3)),
      unfixedPurchasePayableFineGrams: Number(unfixedPurchaseLiabilityFineGrams.toFixed(3)),
      unfixedSaleReceivableFineGrams: Number(unfixedSaleReceivableFineGrams.toFixed(3)),
      netShopFineGoldPositionGrams
    }
  };
};

module.exports = {
  getGSTSummary,
  getGSTR1Report,
  getGSTR3BReport,
  getStockAgingReport,
  getCustomerGoldStatement,
  getStockValuation,
  getCustomerDues,
  getSalespersonCommissions,
  getDualInventoryReconciliation,
  getBusinessIntelligenceInsights: async (tenantId, storeId = null) => {
    const now = Date.now();
    const day90 = new Date(now - 90 * 86400000);
    const day30 = new Date(now - 30 * 86400000);
    const day60 = new Date(now - 60 * 86400000);

    const deadStockItems = [];
    let deadStockValueInr = 0;
    const stockByCategory = new Map();

    const productWhere = await resolveBranchProductWhere(tenantId, storeId, { stock: { gt: 0 } });
    await forEachChunk(
      prisma.product,
      {
        where: productWhere,
        include: { category: { select: { id: true, name: true } } },
        batchSize: 500,
        maxBatches: 100
      },
      async (products) => {
        for (const p of products) {
          const catName = p.category?.name || 'General Jewellery';
          stockByCategory.set(catName, (stockByCategory.get(catName) || 0) + Number(p.stock || 0));

          const ageDays = Math.floor((now - new Date(p.createdAt || now).getTime()) / 86400000);
          if (ageDays >= 90) {
            const val = Number((Number(p.finalPrice || p.price || 0) * Number(p.stock || 1)).toFixed(2));
            deadStockValueInr = Number((deadStockValueInr + val).toFixed(2));
            deadStockItems.push({
              productId: p.id,
              sku: p.sku,
              name: p.name,
              category: catName,
              stock: p.stock,
              ageDays,
              lockedValueInr: val,
              tier: ageDays >= 180 ? 'CRITICAL_180D+' : 'SLOW_90D+'
            });
          }
        }
      }
    );

    const salesByCategory = new Map();
    const anomalies = [];
    let last30Revenue = 0;
    let prev30Revenue = 0;

    await forEachChunk(
      prisma.pOSOrder,
      {
        where: {
          tenantId,
          ...(storeId ? { storeId } : {}),
          status: { not: 'cancelled' },
          createdAt: { gte: day90 }
        },
        include: {
          items: { include: { product: { include: { category: { select: { name: true } } } } } }
        },
        batchSize: 500,
        maxBatches: 100
      },
      async (orders) => {
        for (const o of orders) {
          const gt = Number(o.grandTotal || 0);
          const sub = Number(o.subTotal || gt);
          const disc = Number(o.discountTotal || 0);
          const createdMs = new Date(o.createdAt || now).getTime();

          if (createdMs >= day30.getTime()) last30Revenue += gt;
          else if (createdMs >= day60.getTime()) prev30Revenue += gt;

          const discPct = sub > 0 ? (disc / sub) * 100 : 0;
          if (discPct > 15) {
            anomalies.push({
              type: 'HIGH_DISCOUNT',
              severity: discPct > 25 ? 'high' : 'medium',
              orderNumber: o.orderNumber,
              detail: `Excessive discount ${discPct.toFixed(1)}% (₹${disc} on ₹${sub})`,
              createdAt: o.createdAt
            });
          }

          for (const it of o.items || []) {
            const catName = it.product?.category?.name || 'General Jewellery';
            salesByCategory.set(catName, (salesByCategory.get(catName) || 0) + Number(it.quantity || 1));

            const cost = Number(it.product?.purchasePrice || 0) * Number(it.quantity || 1);
            const exTaxRev = Number(it.totalPrice || Number(it.unitPrice || 0) * Number(it.quantity || 1)) - Number(it.taxAmount || 0);
            if (cost > 0 && exTaxRev < cost) {
              anomalies.push({
                type: 'NEGATIVE_MARGIN',
                severity: 'high',
                orderNumber: o.orderNumber,
                detail: `Sold ${it.product?.sku || 'SKU'} below cost (Ex-Tax Rev ₹${exTaxRev.toFixed(2)} < Cost ₹${cost})`,
                createdAt: o.createdAt
              });
            }
          }
        }
      }
    );

    const reorderSuggestions = [];
    for (const [category, soldQty90] of salesByCategory.entries()) {
      const currentStock = stockByCategory.get(category) || 0;
      const monthlyVelocity = Number((soldQty90 / 3).toFixed(2));
      if (currentStock < monthlyVelocity) {
        reorderSuggestions.push({
          category,
          soldLast90Days: soldQty90,
          monthlyRunRate: monthlyVelocity,
          currentStock,
          recommendedOrderQty: Math.max(1, Math.ceil(monthlyVelocity * 2 - currentStock))
        });
      }
    }

    const growthRatePct = prev30Revenue > 0
      ? Number((((last30Revenue - prev30Revenue) / prev30Revenue) * 100).toFixed(1))
      : (last30Revenue > 0 ? 100 : 0);

    return {
      deadStockCount: deadStockItems.length,
      deadStockValueInr,
      deadStockItems: deadStockItems.sort((a, b) => b.lockedValueInr - a.lockedValueInr).slice(0, 25),
      reorderSuggestions: reorderSuggestions.sort((a, b) => b.recommendedOrderQty - a.recommendedOrderQty),
      anomalyCount: anomalies.length,
      anomalies: anomalies.slice(0, 25),
      salesTrajectory: {
        last30DaysRevenueInr: Number(last30Revenue.toFixed(2)),
        previous30DaysRevenueInr: Number(prev30Revenue.toFixed(2)),
        growthRatePct
      }
    };
  }
};
