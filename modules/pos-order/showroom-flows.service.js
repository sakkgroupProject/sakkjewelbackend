const crypto = require('crypto');
const prisma = require('../../config/prisma');
const ApiError = require('../../utils/ApiError');
const { nextBranchDocumentNumber, buildBusinessSnapshot } = require('../../utils/businessSnapshot');
const inventoryService = require('../product/inventory.service');
const cashbookService = require('../accounting/cashbook.service');
const posOrderService = require('./pos-order.service');

const MEMO_TYPES = ['APPROVAL', 'CONSIGNMENT_OUT', 'CONSIGNMENT_IN', 'EXHIBITION', 'LAYAWAY', 'QUOTATION'];

const INTERNAL_STATE_MAP = {
  APPROVAL: 'ON_APPROVAL',
  CONSIGNMENT_OUT: 'ON_CONSIGNMENT',
  CONSIGNMENT_IN: 'CONSIGNMENT_IN_STOCK',
  EXHIBITION: 'AT_EXHIBITION',
  LAYAWAY: 'RESERVED_LAYAWAY',
  QUOTATION: 'AVAILABLE'
};

const DOC_PREFIX_MAP = {
  APPROVAL: 'APR',
  CONSIGNMENT_OUT: 'CON',
  CONSIGNMENT_IN: 'CNI',
  EXHIBITION: 'EXH',
  LAYAWAY: 'LAY',
  QUOTATION: 'QOT'
};

const createShowroomMemo = async (tenantId, storeId, payload = {}, userId) => {
  const {
    memoType = 'APPROVAL',
    customerId = null,
    partyName,
    partyPhone = null,
    exhibitionName = null,
    dueDate = null,
    advanceAmount = 0,
    advancePaymentMethod = 'cash',
    items = [],
    notes = ''
  } = payload;

  const cleanType = String(memoType).trim().toUpperCase();
  if (!MEMO_TYPES.includes(cleanType)) {
    throw ApiError.badRequest(`Invalid memoType "${memoType}". Allowed: ${MEMO_TYPES.join(', ')}`);
  }
  if (!storeId) throw ApiError.badRequest('Branch / Store ID is required');
  if (!partyName) throw ApiError.badRequest('Customer / Party Name is required');
  if (!Array.isArray(items) || items.length === 0) {
    throw ApiError.badRequest('At least one product item is required');
  }

  return await prisma.$transaction(async (tx) => {
    const store = await tx.store.findFirst({ where: { id: storeId, tenantId } });
    if (!store) throw ApiError.forbidden('Branch not found in your shop');

    const businessSnapshot = await buildBusinessSnapshot({ tx, tenantId, storeId: store.id });
    const memoNumber = await nextBranchDocumentNumber({
      tx,
      tenantId,
      storeId: store.id,
      docType: `MEMO_${cleanType}`,
      prefix: `${businessSnapshot?.invoicePrefix || store.shop_id}-${DOC_PREFIX_MAP[cleanType]}`,
      padLength: 4
    });

    const holdsInventory = cleanType !== 'QUOTATION' && cleanType !== 'CONSIGNMENT_IN';
    let totalValue = 0;
    const itemRows = [];

    for (const line of items) {
      const pid = line.productId || line.product;
      const qty = Math.max(1, Number(line.quantity || 1));
      const prod = await tx.product.findFirst({ where: { id: pid, tenantId, deletedAt: null } });
      if (!prod) throw ApiError.notFound(`Product ${pid} not found in your shop`);

      const unitPrice = Number(line.unitPrice ?? prod.price ?? prod.finalPrice ?? 0);
      const lineTotal = Number((unitPrice * qty).toFixed(2));
      totalValue = Number((totalValue + lineTotal).toFixed(2));

      if (holdsInventory) {
        await inventoryService.updateStock(prod.id, -qty, {
          type: 'adjustment',
          action: `${cleanType}_OUT`,
          referenceType: 'ShowroomMemo',
          performedBy: userId,
          tenantId,
          storeId: store.id,
          preserveStatus: true,
          notes: `${cleanType} Memo #${memoNumber} for ${partyName}`,
          tx
        });
        await tx.product.update({
          where: { id: prod.id },
          data: { internalState: INTERNAL_STATE_MAP[cleanType] }
        });
      }

      itemRows.push({
        productId: prod.id,
        quantity: qty,
        returnedQty: 0,
        convertedQty: 0,
        unitPrice,
        totalValue: lineTotal,
        status: cleanType === 'QUOTATION' ? 'quoted' : 'out'
      });
    }

    const memo = await tx.showroomMemo.create({
      data: {
        tenantId,
        storeId: store.id,
        memoNumber,
        memoType: cleanType,
        customerId: customerId || null,
        partyName: String(partyName).trim(),
        partyPhone: partyPhone || null,
        exhibitionName: exhibitionName || null,
        dueDate: dueDate ? new Date(dueDate) : null,
        advanceAmount: Number(advanceAmount || 0),
        totalValue,
        status: 'open',
        notes,
        businessSnapshot,
        createdById: userId,
        items: { create: itemRows }
      },
      include: { items: true }
    });

    const adv = Number(advanceAmount || 0);
    if (adv > 0) {
      if (advancePaymentMethod === 'cash' && cashbookService.updateCashbookOnEventPrisma) {
        await cashbookService.updateCashbookOnEventPrisma(store.id, adv, 'cash', 'advance', tx);
      }
      if (tx.accountingEntry) {
        const debitCode = advancePaymentMethod === 'cash' ? '1001_CASH' : '1002_BANK';
        const debitName = advancePaymentMethod === 'cash' ? 'Branch Cash in Hand' : 'Branch Bank Account';
        await tx.accountingEntry.createMany({
          data: [
            {
              tenantId,
              storeId: store.id,
              voucherType: 'RECEIPT',
              voucherNumber: memoNumber,
              accountCode: debitCode,
              accountName: debitName,
              debit: adv,
              credit: 0,
              referenceType: 'ShowroomMemo',
              referenceId: memo.id,
              narration: `${cleanType} advance received (${memoNumber})`,
              createdById: userId
            },
            {
              tenantId,
              storeId: store.id,
              voucherType: 'RECEIPT',
              voucherNumber: memoNumber,
              accountCode: '2100_CUSTOMER_ADVANCE',
              accountName: 'Layaway / Approval Customer Advance',
              debit: 0,
              credit: adv,
              referenceType: 'ShowroomMemo',
              referenceId: memo.id,
              narration: `${cleanType} booking liability (${memoNumber})`,
              createdById: userId
            }
          ]
        });
      }
    }

    return memo;
  });
};

const listShowroomMemos = async (tenantId, storeId = null, memoType = null) => {
  return await prisma.showroomMemo.findMany({
    where: {
      tenantId,
      ...(storeId ? { storeId } : {}),
      ...(memoType ? { memoType: String(memoType).toUpperCase() } : {})
    },
    include: { items: true },
    orderBy: { createdAt: 'desc' }
  });
};

const returnShowroomMemoItems = async (tenantId, memoId, payload = {}, userId) => {
  const { items = [] } = payload;
  if (!Array.isArray(items) || items.length === 0) {
    throw ApiError.badRequest('Return items array is required');
  }

  return await prisma.$transaction(async (tx) => {
    const memo = await tx.showroomMemo.findFirst({
      where: { id: memoId, tenantId },
      include: { items: true }
    });
    if (!memo) throw ApiError.notFound('Showroom memo not found');
    if (['converted', 'returned', 'cancelled'].includes(memo.status)) {
      throw ApiError.badRequest(`Memo ${memo.memoNumber} is already ${memo.status}`);
    }

    const holdsInventory = memo.memoType !== 'QUOTATION' && memo.memoType !== 'CONSIGNMENT_IN';

    for (const line of items) {
      const mItem = memo.items.find((i) => i.id === line.itemId || i.productId === line.productId);
      if (!mItem) throw ApiError.notFound(`Product ${line.productId || line.itemId} not in memo ${memo.memoNumber}`);

      const outstandingQty = Number(mItem.quantity) - Number(mItem.returnedQty || 0) - Number(mItem.convertedQty || 0);
      const qtyRet = Number(line.quantity || outstandingQty);
      if (qtyRet <= 0 || qtyRet > outstandingQty) {
        throw ApiError.badRequest(`Cannot return ${qtyRet}; outstanding out quantity is ${outstandingQty}`);
      }

      const nextRet = Number(mItem.returnedQty || 0) + qtyRet;
      const itemFullyClosed = nextRet + Number(mItem.convertedQty || 0) >= Number(mItem.quantity);

      await tx.showroomMemoItem.update({
        where: { id: mItem.id },
        data: {
          returnedQty: nextRet,
          status: itemFullyClosed ? 'returned' : 'out'
        }
      });

      if (holdsInventory) {
        await inventoryService.updateStock(mItem.productId, qtyRet, {
          type: 'adjustment',
          action: `${memo.memoType}_RETURN`,
          referenceId: memo.id,
          referenceType: 'ShowroomMemo',
          performedBy: userId,
          tenantId,
          storeId: memo.storeId,
          preserveStatus: true,
          notes: `Returned from ${memo.memoType} Memo #${memo.memoNumber}`,
          tx
        });
        await tx.product.update({
          where: { id: mItem.productId },
          data: { internalState: 'AVAILABLE', status: 'active' }
        });
      }
    }

    const refreshed = await tx.showroomMemoItem.findMany({ where: { memoId: memo.id } });
    const allReturned = refreshed.every(
      (i) => Number(i.returnedQty || 0) + Number(i.convertedQty || 0) >= Number(i.quantity)
    );

    return await tx.showroomMemo.update({
      where: { id: memo.id },
      data: { status: allReturned ? 'returned' : 'partially_returned' },
      include: { items: true }
    });
  });
};

const convertMemoToSale = async (tenantId, memoId, payload = {}, userId) => {
  const { customerId = null, customerPan = null, payments = [], discount = 0, totalGST = 0, notes = '' } = payload;

  // Step 1: Release temporary memo holds inside a transaction before creating authoritative POSOrder
  const memoContext = await prisma.$transaction(async (tx) => {
    const memo = await tx.showroomMemo.findFirst({
      where: { id: memoId, tenantId },
      include: { items: true }
    });
    if (!memo) throw ApiError.notFound('Showroom memo not found');
    if (['converted', 'returned', 'cancelled'].includes(memo.status)) {
      throw ApiError.badRequest(`Memo ${memo.memoNumber} is already ${memo.status}`);
    }

    const openItems = memo.items.filter(
      (i) => Number(i.quantity) - Number(i.returnedQty || 0) - Number(i.convertedQty || 0) > 0
    );
    if (openItems.length === 0) throw ApiError.badRequest('No open items left on memo to bill');

    const holdsInventory = memo.memoType !== 'QUOTATION' && memo.memoType !== 'CONSIGNMENT_IN';
    if (holdsInventory) {
      for (const mItem of openItems) {
        const billQty = Number(mItem.quantity) - Number(mItem.returnedQty || 0) - Number(mItem.convertedQty || 0);
        await inventoryService.updateStock(mItem.productId, billQty, {
          type: 'adjustment',
          action: `${memo.memoType}_CONVERT_RELEASE`,
          referenceId: memo.id,
          referenceType: 'ShowroomMemo',
          performedBy: userId,
          tenantId,
          storeId: memo.storeId,
          preserveStatus: true,
          notes: `Released from ${memo.memoType} #${memo.memoNumber} for POS billing`,
          tx
        });
        await tx.product.update({
          where: { id: mItem.productId },
          data: { internalState: 'AVAILABLE', status: 'active' }
        });
      }
    }

    return { memo, openItems };
  });

  const { memo, openItems } = memoContext;
  let subTotal = 0;
  const orderItems = openItems.map((mItem) => {
    const qty = Number(mItem.quantity) - Number(mItem.returnedQty || 0) - Number(mItem.convertedQty || 0);
    const lineAmt = Number((Number(mItem.unitPrice || 0) * qty).toFixed(2));
    subTotal = Number((subTotal + lineAmt).toFixed(2));
    return {
      product: mItem.productId,
      productId: mItem.productId,
      quantity: qty,
      price: Number(mItem.unitPrice || 0),
      totalAmount: lineAmt
    };
  });

  const gstAmt = Number(totalGST || 0);
  const discAmt = Number(discount || 0);
  const grandTotal = Number(Math.max(0, subTotal + gstAmt - discAmt).toFixed(2));
  const adv = Number(memo.advanceAmount || 0);

  const finalPayments = [...(payments || [])];
  if (adv > 0 && !finalPayments.some((p) => p.method === 'layaway_advance')) {
    finalPayments.unshift({ method: 'layaway_advance', amount: Math.min(adv, grandTotal) });
  }
  const paidSum = finalPayments.reduce((s, p) => s + Number(p.amount || 0), 0);
  if (paidSum < grandTotal) {
    finalPayments.push({ method: 'cash', amount: Number((grandTotal - paidSum).toFixed(2)) });
  }

  const posOrder = await posOrderService.createOrder({
    tenantId,
    storeId: memo.storeId,
    customerId: customerId || memo.customerId || null,
    customerPan,
    billedBy: userId,
    subTotal,
    totalGST: gstAmt,
    discount: discAmt,
    grandTotal,
    items: orderItems,
    payments: finalPayments,
    notes: `${notes ? notes + ' || ' : ''}Converted from ${memo.memoType} ${memo.memoNumber}`
  });

  await prisma.$transaction(async (tx) => {
    for (const mItem of openItems) {
      const qty = Number(mItem.quantity) - Number(mItem.returnedQty || 0) - Number(mItem.convertedQty || 0);
      await tx.showroomMemoItem.update({
        where: { id: mItem.id },
        data: { convertedQty: Number(mItem.convertedQty || 0) + qty, status: 'converted' }
      });
    }
    await tx.showroomMemo.update({
      where: { id: memo.id },
      data: { status: 'converted', convertedOrderId: posOrder.id }
    });
  });

  return { memoId: memo.id, memoNumber: memo.memoNumber, posOrder };
};

const issueGiftVoucher = async (tenantId, storeId, payload = {}, userId) => {
  const {
    code = null,
    issuedToCustomerId = null,
    recipientName,
    recipientPhone = null,
    amount,
    paymentMethod = 'cash',
    expiryDays = 365
  } = payload;

  const numAmt = Number(amount);
  if (!recipientName || !numAmt || numAmt <= 0) {
    throw ApiError.badRequest('recipientName and positive voucher amount are required');
  }

  const cleanCode = code
    ? String(code).trim().toUpperCase()
    : `GV-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

  const dup = await prisma.giftVoucher.findFirst({ where: { tenantId, code: cleanCode } });
  if (dup) throw ApiError.conflict(`Gift voucher code "${cleanCode}" already exists`);

  const expiryDate = new Date();
  expiryDate.setDate(expiryDate.getDate() + Number(expiryDays || 365));

  return await prisma.$transaction(async (tx) => {
    const voucher = await tx.giftVoucher.create({
      data: {
        tenantId,
        storeId: storeId || null,
        code: cleanCode,
        issuedToCustomerId: issuedToCustomerId || null,
        recipientName: String(recipientName).trim(),
        recipientPhone: recipientPhone || null,
        initialAmount: numAmt,
        remainingBalance: numAmt,
        paymentMethod,
        expiryDate,
        status: 'active',
        createdById: userId
      }
    });

    if (paymentMethod === 'cash' && storeId && cashbookService.updateCashbookOnEventPrisma) {
      await cashbookService.updateCashbookOnEventPrisma(storeId, numAmt, 'cash', 'advance', tx);
    }

    if (tx.accountingEntry) {
      const debitCode = paymentMethod === 'cash' ? '1001_CASH' : '1002_BANK';
      const debitName = paymentMethod === 'cash' ? 'Branch Cash in Hand' : 'Branch Bank Account';
      await tx.accountingEntry.createMany({
        data: [
          {
            tenantId,
            storeId: storeId || null,
            voucherType: 'RECEIPT',
            voucherNumber: cleanCode,
            accountCode: debitCode,
            accountName: debitName,
            debit: numAmt,
            credit: 0,
            referenceType: 'GiftVoucher',
            referenceId: voucher.id,
            narration: `Gift Voucher ${cleanCode} issued to ${recipientName}`,
            createdById: userId
          },
          {
            tenantId,
            storeId: storeId || null,
            voucherType: 'RECEIPT',
            voucherNumber: cleanCode,
            accountCode: '2110_GIFT_VOUCHER_LIABILITY',
            accountName: 'Unredeemed Gift Voucher Liability',
            debit: 0,
            credit: numAmt,
            referenceType: 'GiftVoucher',
            referenceId: voucher.id,
            narration: `Deferred liability for Gift Voucher ${cleanCode}`,
            createdById: userId
          }
        ]
      });
    }

    return voucher;
  });
};

const listGiftVouchers = async (tenantId) => {
  return await prisma.giftVoucher.findMany({ where: { tenantId }, orderBy: { createdAt: 'desc' } });
};

const verifyGiftVoucher = async (tenantId, code) => {
  const cleanCode = String(code || '').trim().toUpperCase();
  const v = await prisma.giftVoucher.findFirst({ where: { tenantId, code: cleanCode } });
  if (!v) throw ApiError.notFound(`Gift Voucher "${cleanCode}" not found`);
  if (v.expiryDate && new Date(v.expiryDate) < new Date()) {
    throw ApiError.badRequest(`Gift Voucher ${cleanCode} expired on ${new Date(v.expiryDate).toLocaleDateString()}`);
  }
  if (!['active', 'partially_redeemed'].includes(v.status) || Number(v.remainingBalance) <= 0) {
    throw ApiError.badRequest(`Gift Voucher ${cleanCode} has status "${v.status}" with ₹0 remaining balance`);
  }
  return v;
};

module.exports = {
  MEMO_TYPES,
  createShowroomMemo,
  listShowroomMemos,
  returnShowroomMemoItems,
  convertMemoToSale,
  issueGiftVoucher,
  listGiftVouchers,
  verifyGiftVoucher
};
