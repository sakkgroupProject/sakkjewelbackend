const prisma = require('../../config/prisma');
const { validateAndCheckDuplicateUtr } = require('../../utils/utrValidator');
const { nextBranchDocumentNumber, buildBusinessSnapshot } = require('../../utils/businessSnapshot');
const { assertPeriodUnlocked, postSimpleSaleAccounting } = require('../accounting/accounting.service');
const { parseDateRangeFilter } = require('../../utils/dateRange');

const createImitationSale = async (req, res) => {
  try {
    const { customerId, productName, unitPrice, discount, gstAmount, grandTotal, paymentMode, utrNumber, notes } = req.body;
    const staffId = req.user.id;
    const tenantId = req.tenantId;
    const storeId = req.branchId;

    const cleanProductName = String(productName || '').trim();
    const numUnitPrice = Number(unitPrice);
    const numDiscount = Number(discount || 0);
    if (!cleanProductName || isNaN(numUnitPrice) || numUnitPrice <= 0) {
      return res.status(400).json({ success: false, message: 'Product Name and a valid positive Price are required' });
    }
    if (isNaN(numDiscount) || numDiscount < 0 || numDiscount > numUnitPrice) {
      return res.status(400).json({ success: false, message: 'Discount must be between 0 and unitPrice' });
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
      finalNotes = (finalNotes ? finalNotes + '||' : '') + `PAYMENT_REF:${specificMethod}:UTR:${validatedUtr}:${grandTotal}`;
    }

    await assertPeriodUnlocked(tenantId);

    const sale = await prisma.$transaction(async (tx) => {
      const businessSnapshot = await buildBusinessSnapshot({ tx, tenantId, storeId });
      const orderNumber = await nextBranchDocumentNumber({
        tx,
        tenantId,
        storeId,
        docType: 'IMITATION',
        prefix: `${businessSnapshot?.invoicePrefix || req.shopCode || 'IMU'}-IMU`
      });

      const createdSale = await tx.imitationSale.create({
        data: {
          tenantId,
          storeId,
          orderNumber,
          customerId: customerId || null,
          staffId,
          productName,
          unitPrice,
          discount: discount || 0,
          gstAmount: gstAmount || 0,
          grandTotal,
          paymentMode: paymentMode || 'cash',
          notes: finalNotes,
          businessSnapshot
        },
        include: {
          staff: { select: { id: true, name: true } },
          customer: { select: { id: true, name: true, phone: true, email: true, panNumber: true, gstNumber: true, addresses: true } }
        }
      });

      await postSimpleSaleAccounting({
        tx,
        tenantId,
        storeId,
        referenceType: 'ImitationSale',
        referenceId: createdSale.id,
        voucherNumber: orderNumber,
        grandTotal,
        gstAmount: gstAmount || 0,
        paymentMode: paymentMode || 'cash',
        staffId,
        narration: `Imitation Sale ${orderNumber} (${productName})`
      });

      return createdSale;
    });

    res.status(201).json({ success: true, data: sale, message: 'Imitation sale created successfully' });
  } catch (error) {
    console.error('Error creating imitation sale:', error);
    const statusCode = error.statusCode || 500;
    res.status(statusCode).json({ success: false, message: error.message || 'Failed to create imitation sale', error: error.message });
  }
};

const getImitationSales = async (req, res) => {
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
        { productName: { contains: search, mode: 'insensitive' } },
        { customer: { name: { contains: search, mode: 'insensitive' } } },
        { customer: { phone: { contains: search, mode: 'insensitive' } } }
      ];
    }

    const [sales, total] = await Promise.all([
      prisma.imitationSale.findMany({
        where,
        skip: parseInt(skip, 10),
        take: parseInt(limit, 10),
        orderBy: { createdAt: 'desc' },
        include: {
          customer: { include: { addresses: true } },
          staff: { select: { id: true, name: true } }
        }
      }),
      prisma.imitationSale.count({ where })
    ]);

    res.status(200).json({
      success: true,
      data: {
        items: sales,
        total,
        page: parseInt(page, 10),
        totalPages: Math.ceil(total / limit)
      }
    });
  } catch (error) {
    console.error('Error fetching imitation sales:', error);
    const statusCode = error.statusCode || 500;
    res.status(statusCode).json({ success: false, message: error.message || 'Failed to fetch imitation sales', error: error.message });
  }
};

const getImitationSaleById = async (req, res) => {
  try {
    const sale = await prisma.imitationSale.findFirst({
      where: { id: req.params.id, tenantId: req.tenantId },
      include: {
        customer: { include: { addresses: true } },
        staff: { select: { id: true, name: true } }
      }
    });

    if (!sale) return res.status(404).json({ success: false, message: 'Sale not found' });
    res.status(200).json({ success: true, data: sale });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to fetch imitation sale', error: error.message });
  }
};

const updateImitationSale = async (req, res) => {
  try {
    const existing = await prisma.imitationSale.findFirst({ where: { id: req.params.id, tenantId: req.tenantId } });
    if (!existing) return res.status(404).json({ success: false, message: 'Sale not found' });

    const { status, notes } = req.body;
    const sale = await prisma.imitationSale.update({
      where: { id: existing.id },
      data: { status, notes }
    });
    res.status(200).json({ success: true, data: sale, message: 'Sale updated successfully' });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to update imitation sale', error: error.message });
  }
};

const deleteImitationSale = async (req, res) => {
  try {
    const existing = await prisma.imitationSale.findFirst({ where: { id: req.params.id, tenantId: req.tenantId } });
    if (!existing) return res.status(404).json({ success: false, message: 'Sale not found' });

    await assertPeriodUnlocked(req.tenantId);

    await prisma.$transaction(async (tx) => {
      await postSimpleSaleAccounting({
        tx,
        tenantId: existing.tenantId,
        storeId: existing.storeId,
        referenceType: 'ImitationSale',
        referenceId: existing.id,
        voucherNumber: `REV-${existing.orderNumber}`,
        grandTotal: existing.grandTotal,
        gstAmount: existing.gstAmount || 0,
        paymentMode: existing.paymentMode || 'cash',
        staffId: req.user.id,
        narration: `Reversal of deleted Imitation Sale ${existing.orderNumber}`,
        isReversal: true
      });
      await tx.imitationSale.delete({ where: { id: existing.id } });
    });
    res.status(200).json({ success: true, message: 'Sale deleted successfully' });
  } catch (error) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Failed to delete imitation sale' });
  }
};

module.exports = {
  createImitationSale,
  getImitationSales,
  getImitationSaleById,
  updateImitationSale,
  deleteImitationSale
};
