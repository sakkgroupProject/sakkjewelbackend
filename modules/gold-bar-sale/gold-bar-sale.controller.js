const prisma = require('../../config/prisma');
const { validateAndCheckDuplicateUtr } = require('../../utils/utrValidator');
const { nextBranchDocumentNumber, buildBusinessSnapshot } = require('../../utils/businessSnapshot');
const { assertPeriodUnlocked, postSimpleSaleAccounting } = require('../accounting/accounting.service');
const { parseDateRangeFilter } = require('../../utils/dateRange');

const creategoldBarSale = async (req, res) => {
  try {
    const { customerId, purity, quantity, netWeight, grossWeight, metalRate, gstAmount, grandTotal, paymentMode, customerPan, utrNumber, notes } = req.body;
    const staffId = req.user.id;
    const tenantId = req.tenantId;
    const storeId = req.branchId;

    const numQty = Math.max(1, parseInt(quantity, 10) || 1);
    const numNetWeight = Number(netWeight);
    const numMetalRate = Number(metalRate);
    if (isNaN(numNetWeight) || numNetWeight <= 0 || isNaN(numMetalRate) || numMetalRate <= 0) {
      return res.status(400).json({ success: false, message: 'Valid positive netWeight and metalRate are required' });
    }
    const cleanPan = customerPan ? String(customerPan).trim().toUpperCase() : '';
    if (Number(grandTotal) > 200000 && !cleanPan) {
      return res.status(400).json({ success: false, message: 'Customer PAN is mandatory for Gold Bar sales above ₹2 Lakhs' });
    }
    if (cleanPan && !/^[A-Z]{5}[0-9]{4}[A-Z]{1}$/.test(cleanPan)) {
      return res.status(400).json({ success: false, message: 'Invalid Customer PAN format (e.g. ABCDE1234F)' });
    }
    if (customerId) {
      const cust = await prisma.user.findFirst({ where: { id: customerId, tenantId }, select: { id: true } });
      if (!cust) {
        return res.status(404).json({ success: false, message: 'Customer not found in your shop' });
      }
    }

    let finalNotes = notes || '';
    let validatedUtr = null;

    if (['neft', 'rtgs', 'neft_rtgs', 'bank_transfer'].includes(paymentMode)) {
      try {
        validatedUtr = await validateAndCheckDuplicateUtr(prisma, utrNumber, paymentMode.toUpperCase(), tenantId);
      } catch (utrErr) {
        return res.status(400).json({ success: false, message: utrErr.message });
      }

      const specificMethod = paymentMode === 'rtgs' ? 'rtgs' : 'neft';
      try {
        const parsed = finalNotes ? JSON.parse(finalNotes) : {};
        parsed.utrNumber = validatedUtr;
        parsed.paymentMode = specificMethod;
        parsed.paymentRef = `PAYMENT_REF:${specificMethod}:UTR:${validatedUtr}:${grandTotal}`;
        finalNotes = JSON.stringify(parsed);
      } catch {
        finalNotes = (finalNotes ? finalNotes + '||' : '') + `PAYMENT_REF:${specificMethod}:UTR:${validatedUtr}:${grandTotal}`;
      }
    }

    await assertPeriodUnlocked(tenantId);

    const sale = await prisma.$transaction(async (tx) => {
      const businessSnapshot = await buildBusinessSnapshot({ tx, tenantId, storeId });
      const orderNumber = await nextBranchDocumentNumber({
        tx,
        tenantId,
        storeId,
        docType: 'INVOICE',
        prefix: businessSnapshot?.invoicePrefix || req.shopCode || 'GB'
      });

      const createdSale = await tx.goldBarSale.create({
        data: {
          tenantId,
          storeId,
          orderNumber,
          customerId: customerId || null,
          staffId,
          purity,
          quantity: quantity || 1,
          netWeight,
          grossWeight,
          metalRate,
          gstAmount: gstAmount || 0,
          grandTotal,
          paymentMode: paymentMode || 'cash',
          customerPan: customerPan || null,
          notes: finalNotes,
          businessSnapshot
        }
      });

      // Deduct bullion pool if tracked in RawMetalStock for this branch & purity
      let bullionCostBasis = 0;
      const totalSoldGrams = Number((numNetWeight * numQty).toFixed(3));
      const cleanPurity = String(purity || '').replace(/%/g, '').trim();
      if (tx.rawMetalStock && storeId && cleanPurity && totalSoldGrams > 0) {
        const rawPool = await tx.rawMetalStock.findFirst({
          where: {
            tenantId,
            storeId,
            metalType: { equals: 'gold', mode: 'insensitive' },
            purity: { in: [cleanPurity, `${cleanPurity}%`], mode: 'insensitive' }
          }
        });
        if (rawPool && Number(rawPool.balanceGrams) >= totalSoldGrams) {
          if (Number(rawPool.avgCostPerGram || 0) > 0) {
            bullionCostBasis = Number((totalSoldGrams * Number(rawPool.avgCostPerGram)).toFixed(2));
          }
          await tx.rawMetalStock.update({
            where: { id: rawPool.id },
            data: { balanceGrams: Number((Number(rawPool.balanceGrams) - totalSoldGrams).toFixed(3)) }
          });
        }
      }

      await postSimpleSaleAccounting({
        tx,
        tenantId,
        storeId,
        referenceType: 'GoldBarSale',
        referenceId: createdSale.id,
        voucherNumber: orderNumber,
        grandTotal,
        gstAmount: gstAmount || 0,
        paymentMode: paymentMode || 'cash',
        staffId,
        narration: `Bullion Gold Bar Sale ${orderNumber} (${purity || '24K'})`
      });

      if (bullionCostBasis > 0 && tx.accountingEntry) {
        await tx.accountingEntry.createMany({
          data: [
            {
              tenantId,
              storeId: storeId || null,
              voucherType: 'SALES',
              voucherNumber: orderNumber,
              accountCode: '5200_COGS',
              accountName: 'Cost of Bullion Sold',
              debit: bullionCostBasis,
              credit: 0,
              referenceType: 'GoldBarSale',
              referenceId: createdSale.id,
              narration: `Bullion COGS ${orderNumber}`,
              createdById: staffId
            },
            {
              tenantId,
              storeId: storeId || null,
              voucherType: 'SALES',
              voucherNumber: orderNumber,
              accountCode: '1300_INVENTORY',
              accountName: 'Raw Bullion Stock Inventory',
              debit: 0,
              credit: bullionCostBasis,
              referenceType: 'GoldBarSale',
              referenceId: createdSale.id,
              narration: `Bullion stock deduction ${orderNumber}`,
              createdById: staffId
            }
          ]
        });
      }

      return createdSale;
    });

    res.status(201).json({ success: true, data: sale, message: 'Gold Bar sale created successfully' });
  } catch (error) {
    console.error('Error creating Gold Bar sale:', error);
    const statusCode = error.statusCode || 500;
    res.status(statusCode).json({ success: false, message: error.message || 'Failed to create Gold Bar sale', error: error.message });
  }
};

const getgoldBarSales = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 10));
    const { search = '', date = '', startDate = '', endDate = '' } = req.query;
    const skip = (page - 1) * limit;

    const where = {
      tenantId: req.tenantId,
      ...(req.branchId && !req.membership?.canAccessAllBranches ? { storeId: req.branchId } : {}),
      ...(req.branchId && req.query.branchOnly === 'true' ? { storeId: req.branchId } : {})
    };

    if (startDate || endDate) {
      where.createdAt = parseDateRangeFilter(startDate, endDate);
    } else if (date) {
      where.createdAt = parseDateRangeFilter(date, date);
    }

    if (search) {
      where.OR = [
        { orderNumber: { contains: search, mode: 'insensitive' } },
        { customerPan: { contains: search, mode: 'insensitive' } },
        { customer: { name: { contains: search, mode: 'insensitive' } } },
        { customer: { phone: { contains: search, mode: 'insensitive' } } }
      ];
    }

    const [sales, total] = await Promise.all([
      prisma.goldBarSale.findMany({
        where,
        skip: parseInt(skip, 10),
        take: parseInt(limit, 10),
        orderBy: { createdAt: 'desc' },
        include: {
          customer: { select: { id: true, name: true, phone: true, email: true, panNumber: true, gstNumber: true, addresses: true } },
          staff: { select: { id: true, name: true } }
        }
      }),
      prisma.goldBarSale.count({ where })
    ]);

    res.status(200).json({
      success: true,
      data: {
        items: sales,
        total,
        page,
        totalPages: Math.max(1, Math.ceil(total / limit))
      }
    });
  } catch (error) {
    console.error('Error fetching Gold Bar sales:', error);
    const statusCode = error.statusCode || 500;
    res.status(statusCode).json({ success: false, message: error.message || 'Failed to fetch Gold Bar sales', error: error.message });
  }
};

const getgoldBarSaleById = async (req, res) => {
  try {
    const sale = await prisma.goldBarSale.findFirst({
      where: {
        id: req.params.id,
        tenantId: req.tenantId,
        ...(req.branchId && !req.membership?.canAccessAllBranches ? { storeId: req.branchId } : {})
      },
      include: {
        customer: { select: { id: true, name: true, phone: true, email: true, panNumber: true, gstNumber: true, addresses: true } },
        staff: { select: { id: true, name: true } }
      }
    });

    if (!sale) return res.status(404).json({ success: false, message: 'Sale not found' });
    res.status(200).json({ success: true, data: sale });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to fetch Gold Bar sale', error: error.message });
  }
};

const updategoldBarSale = async (req, res) => {
  try {
    const existing = await prisma.goldBarSale.findFirst({ where: { id: req.params.id, tenantId: req.tenantId } });
    if (!existing) return res.status(404).json({ success: false, message: 'Sale not found' });

    const { status, notes } = req.body;
    const sale = await prisma.goldBarSale.update({
      where: { id: existing.id },
      data: { status, notes }
    });
    res.status(200).json({ success: true, data: sale, message: 'Sale updated successfully' });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to update Gold Bar sale', error: error.message });
  }
};

const deletegoldBarSale = async (req, res) => {
  try {
    const existing = await prisma.goldBarSale.findFirst({ where: { id: req.params.id, tenantId: req.tenantId } });
    if (!existing) return res.status(404).json({ success: false, message: 'Sale not found' });

    await assertPeriodUnlocked(req.tenantId);

    await prisma.$transaction(async (tx) => {
      await postSimpleSaleAccounting({
        tx,
        tenantId: existing.tenantId,
        storeId: existing.storeId,
        referenceType: 'GoldBarSale',
        referenceId: existing.id,
        voucherNumber: `REV-${existing.orderNumber}`,
        grandTotal: existing.grandTotal,
        gstAmount: existing.gstAmount || 0,
        paymentMode: existing.paymentMode || 'cash',
        staffId: req.user.id,
        narration: `Reversal of deleted Gold Bar Sale ${existing.orderNumber}`,
        isReversal: true
      });
      await tx.goldBarSale.delete({ where: { id: existing.id } });
    });
    res.status(200).json({ success: true, message: 'Gold Bar sale deleted successfully' });
  } catch (error) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Failed to delete Gold Bar sale' });
  }
};

module.exports = {
  creategoldBarSale,
  getgoldBarSales,
  getgoldBarSaleById,
  updategoldBarSale,
  deletegoldBarSale
};
