const prisma = require('../../config/prisma');
const ApiError = require('../../utils/ApiError');
const cashbookService = require('../accounting/cashbook.service');

const markAttendance = async (tenantId, storeId = null, payload = {}) => {
  const { userId, date = new Date().toISOString().slice(0, 10), status = 'present', notes = '' } = payload;
  if (!userId) throw ApiError.badRequest('Employee userId is required');
  const allowed = ['present', 'half_day', 'absent', 'leave'];
  if (!allowed.includes(status)) throw ApiError.badRequest(`Invalid attendance status. Allowed: ${allowed.join(', ')}`);

  const emp = await prisma.user.findFirst({ where: { id: userId, tenantId } });
  if (!emp) throw ApiError.notFound('Employee not found in your shop');

  const existing = await prisma.employeeAttendance.findFirst({
    where: { tenantId, userId, date }
  });
  if (existing) {
    return await prisma.employeeAttendance.update({
      where: { id: existing.id },
      data: { status, notes, checkOutAt: new Date() }
    });
  }

  return await prisma.employeeAttendance.create({
    data: {
      tenantId,
      storeId: storeId || emp.homeBranchId || null,
      userId,
      date,
      status,
      checkInAt: new Date(),
      notes
    }
  });
};

const listAttendance = async (tenantId, month = null) => {
  const prefix = month || new Date().toISOString().slice(0, 7);
  const [rows, users] = await Promise.all([
    prisma.employeeAttendance.findMany({ where: { tenantId }, orderBy: { createdAt: 'desc' } }),
    prisma.user.findMany({ where: { tenantId, role: { not: 'user' } }, select: { id: true, name: true, role: true } })
  ]);
  const userMap = new Map(users.map((u) => [u.id, u]));
  return rows
    .filter((r) => String(r.date || '').startsWith(prefix))
    .map((r) => ({ ...r, employee: userMap.get(r.userId) || null }));
};

const requestLeave = async (tenantId, userId, payload = {}) => {
  const { leaveType = 'casual', startDate, endDate, reason } = payload;
  if (!startDate || !endDate || !reason) {
    throw ApiError.badRequest('startDate, endDate, and reason are required');
  }
  return await prisma.employeeLeave.create({
    data: {
      tenantId,
      userId,
      leaveType,
      startDate,
      endDate,
      reason: String(reason).trim(),
      status: 'pending'
    }
  });
};

const reviewLeave = async (tenantId, leaveId, { status }, reviewerId) => {
  if (!['approved', 'rejected'].includes(status)) {
    throw ApiError.badRequest('Leave review status must be approved or rejected');
  }
  const lv = await prisma.employeeLeave.findFirst({ where: { id: leaveId, tenantId } });
  if (!lv) throw ApiError.notFound('Leave request not found');
  return await prisma.employeeLeave.update({
    where: { id: lv.id },
    data: { status, approvedById: reviewerId }
  });
};

const listLeaves = async (tenantId) => {
  const [rows, users] = await Promise.all([
    prisma.employeeLeave.findMany({ where: { tenantId }, orderBy: { createdAt: 'desc' } }),
    prisma.user.findMany({ where: { tenantId, role: { not: 'user' } }, select: { id: true, name: true, role: true } })
  ]);
  const userMap = new Map(users.map((u) => [u.id, u]));
  return rows.map((r) => ({ ...r, employee: userMap.get(r.userId) || null }));
};

const setSalesTarget = async (tenantId, storeId = null, payload = {}) => {
  const { userId, month = new Date().toISOString().slice(0, 7), targetAmount = 0, targetGoldGrams = 0 } = payload;
  if (!userId) throw ApiError.badRequest('Employee userId is required');
  const existing = await prisma.salesTarget.findFirst({ where: { tenantId, userId, month } });
  if (existing) {
    return await prisma.salesTarget.update({
      where: { id: existing.id },
      data: {
        targetAmount: Number(targetAmount || 0),
        targetGoldGrams: Number(targetGoldGrams || 0)
      }
    });
  }
  return await prisma.salesTarget.create({
    data: {
      tenantId,
      storeId,
      userId,
      month,
      targetAmount: Number(targetAmount || 0),
      targetGoldGrams: Number(targetGoldGrams || 0)
    }
  });
};

const listSalesTargets = async (tenantId, month = null) => {
  const m = month || new Date().toISOString().slice(0, 7);
  const start = new Date(`${m}-01T00:00:00Z`);
  const end = new Date(start);
  end.setMonth(end.getMonth() + 1);

  const [targets, users, orders] = await Promise.all([
    prisma.salesTarget.findMany({ where: { tenantId, month: m } }),
    prisma.user.findMany({ where: { tenantId, role: { not: 'user' } }, select: { id: true, name: true, role: true } }),
    prisma.pOSOrder.findMany({
      where: { tenantId, status: { not: 'cancelled' }, createdAt: { gte: start, lt: end } },
      include: { items: true }
    })
  ]);

  const userMap = new Map(users.map((u) => [u.id, u]));
  return targets.map((t) => {
    const staffOrders = orders.filter((o) => o.staffId === t.userId);
    const achievedAmount = Number(staffOrders.reduce((s, o) => s + Number(o.grandTotal || 0), 0).toFixed(2));
    const achievedGoldGrams = Number(
      staffOrders
        .flatMap((o) => o.items || [])
        .reduce((s, it) => s + Number(it.netWeight || it.itemSnapshot?.netWeight || 0) * Number(it.quantity || 1), 0)
        .toFixed(3)
    );
    const pct = Number(t.targetAmount) > 0 ? Number(((achievedAmount / Number(t.targetAmount)) * 100).toFixed(1)) : 0;
    return {
      ...t,
      employee: userMap.get(t.userId) || null,
      achievedAmount,
      achievedGoldGrams,
      attainmentPercent: pct
    };
  });
};

const processPayrollRun = async (tenantId, storeId = null, payload = {}, performedBy) => {
  const {
    userId,
    month = new Date().toISOString().slice(0, 7),
    baseSalary,
    commissionAmount = 0,
    bonus = 0,
    deductions = 0,
    paymentMethod = 'bank'
  } = payload;

  if (!userId || baseSalary === undefined) {
    throw ApiError.badRequest('userId and baseSalary are required for Payroll run');
  }
  const emp = await prisma.user.findFirst({ where: { id: userId, tenantId } });
  if (!emp) throw ApiError.notFound('Employee not found in your shop');

  const existing = await prisma.payrollRun.findFirst({ where: { tenantId, userId, month } });
  if (existing) throw ApiError.conflict(`Payroll already processed for ${emp.name} for ${month}`);

  const netPay = Number(
    Math.max(0, Number(baseSalary) + Number(commissionAmount || 0) + Number(bonus || 0) - Number(deductions || 0)).toFixed(2)
  );
  if (netPay <= 0) throw ApiError.badRequest('Computed netPay must be positive');

  const resolvedStoreId = storeId || emp.homeBranchId || null;

  return await prisma.$transaction(async (tx) => {
    const run = await tx.payrollRun.create({
      data: {
        tenantId,
        storeId: resolvedStoreId,
        userId,
        month,
        baseSalary: Number(baseSalary),
        commissionAmount: Number(commissionAmount || 0),
        bonus: Number(bonus || 0),
        deductions: Number(deductions || 0),
        netPay,
        paymentMethod,
        status: 'paid',
        createdById: performedBy
      }
    });

    if (paymentMethod === 'cash' && resolvedStoreId && cashbookService.updateCashbookOnEventPrisma) {
      await cashbookService.updateCashbookOnEventPrisma(resolvedStoreId, netPay, 'cash', 'expense', tx);
    }

    if (tx.accountingEntry) {
      const creditCode = paymentMethod === 'cash' ? '1001_CASH' : '1002_BANK';
      const creditName = paymentMethod === 'cash' ? 'Branch Cash in Hand' : 'Branch Bank Account';
      await tx.accountingEntry.createMany({
        data: [
          {
            tenantId,
            storeId: resolvedStoreId,
            voucherType: 'PAYMENT',
            voucherNumber: `PAY-${month}-${emp.name.slice(0, 4).toUpperCase()}`,
            accountCode: '5100_SALARY_EXPENSE',
            accountName: 'Employee Salaries & Commission Expense',
            debit: netPay,
            credit: 0,
            referenceType: 'PayrollRun',
            referenceId: run.id,
            narration: `Payroll ${month} for ${emp.name}`,
            createdById: performedBy
          },
          {
            tenantId,
            storeId: resolvedStoreId,
            voucherType: 'PAYMENT',
            voucherNumber: `PAY-${month}-${emp.name.slice(0, 4).toUpperCase()}`,
            accountCode: creditCode,
            accountName: creditName,
            debit: 0,
            credit: netPay,
            referenceType: 'PayrollRun',
            referenceId: run.id,
            narration: `Salary payout ${month} (${emp.name})`,
            createdById: performedBy
          }
        ]
      });
    }

    return run;
  });
};

const listPayrollRuns = async (tenantId, month = null) => {
  const [rows, users] = await Promise.all([
    prisma.payrollRun.findMany({
      where: { tenantId, ...(month ? { month } : {}) },
      orderBy: { createdAt: 'desc' }
    }),
    prisma.user.findMany({ where: { tenantId, role: { not: 'user' } }, select: { id: true, name: true, role: true } })
  ]);
  const userMap = new Map(users.map((u) => [u.id, u]));
  return rows.map((r) => ({ ...r, employee: userMap.get(r.userId) || null }));
};

module.exports = {
  markAttendance,
  listAttendance,
  requestLeave,
  reviewLeave,
  listLeaves,
  setSalesTarget,
  listSalesTargets,
  processPayrollRun,
  listPayrollRuns
};
