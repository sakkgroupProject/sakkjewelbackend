const prisma = require('../../config/prisma');
const ApiError = require('../../utils/ApiError');
const { nextBranchDocumentNumber } = require('../../utils/businessSnapshot');

const createAppointment = async (tenantId, storeId = null, payload) => {
  const { customerId, staffId = null, purpose = 'Bridal Consultation', scheduledAt, notes = '' } = payload;
  if (!customerId || !scheduledAt) throw ApiError.badRequest('customerId and scheduledAt are required');
  const customer = await prisma.user.findFirst({ where: { id: customerId, tenantId } });
  if (!customer) throw ApiError.notFound('Customer not found');

  return await prisma.customerAppointment.create({
    data: {
      tenantId,
      storeId,
      customerId,
      staffId,
      purpose,
      scheduledAt: new Date(scheduledAt),
      status: 'scheduled',
      notes
    }
  });
};

const listAppointments = async (tenantId, storeId = null) => {
  return await prisma.customerAppointment.findMany({
    where: { tenantId, ...(storeId ? { storeId } : {}) },
    orderBy: { scheduledAt: 'asc' }
  });
};

const updateAppointment = async (tenantId, appointmentId, payload = {}) => {
  const appt = await prisma.customerAppointment.findFirst({ where: { id: appointmentId, tenantId } });
  if (!appt) throw ApiError.notFound('Appointment not found');
  const nextStatus = payload.status;
  if (nextStatus && !['scheduled', 'completed', 'cancelled'].includes(nextStatus)) {
    throw ApiError.badRequest('Invalid status. Allowed: scheduled, completed, cancelled');
  }
  return await prisma.customerAppointment.update({
    where: { id: appt.id },
    data: {
      ...(payload.purpose ? { purpose: payload.purpose } : {}),
      ...(payload.scheduledAt ? { scheduledAt: new Date(payload.scheduledAt) } : {}),
      ...(payload.staffId !== undefined ? { staffId: payload.staffId } : {}),
      ...(nextStatus ? { status: nextStatus } : {}),
      ...(payload.notes !== undefined ? { notes: payload.notes } : {})
    }
  });
};

const deleteAppointment = async (tenantId, appointmentId) => {
  const appt = await prisma.customerAppointment.findFirst({ where: { id: appointmentId, tenantId } });
  if (!appt) throw ApiError.notFound('Appointment not found');
  await prisma.customerAppointment.delete({ where: { id: appt.id } });
  return { deleted: true, id: appt.id };
};

const createComplaint = async (tenantId, payload) => {
  const { customerId, category = 'service', subject, description } = payload;
  if (!customerId || !subject || !description) {
    throw ApiError.badRequest('customerId, subject, and description are required');
  }
  const count = await prisma.customerComplaint.count({ where: { tenantId } });
  const ticketNumber = `CMP-${String(count + 1).padStart(5, '0')}`;

  return await prisma.customerComplaint.create({
    data: {
      tenantId,
      customerId,
      ticketNumber,
      category,
      subject,
      description,
      status: 'open'
    }
  });
};

const listComplaints = async (tenantId, { status, customerId } = {}) => {
  const where = { tenantId };
  if (status && status !== 'all') where.status = status;
  if (customerId) where.customerId = customerId;
  const complaints = await prisma.customerComplaint.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    take: 200
  });
  const customerIds = [...new Set(complaints.map((c) => c.customerId).filter(Boolean))];
  const customers = customerIds.length
    ? await prisma.user.findMany({
        where: { tenantId, id: { in: customerIds } },
        select: { id: true, name: true, phone: true }
      })
    : [];
  const customerMap = new Map(customers.map((u) => [u.id, u]));
  return complaints.map((c) => ({ ...c, customer: customerMap.get(c.customerId) || null }));
};

const resolveComplaint = async (tenantId, complaintId, { status = 'resolved', resolutionNotes = '' }) => {
  const cmp = await prisma.customerComplaint.findFirst({ where: { id: complaintId, tenantId } });
  if (!cmp) throw ApiError.notFound('Complaint ticket not found');
  return await prisma.customerComplaint.update({
    where: { id: cmp.id },
    data: { status, resolutionNotes }
  });
};

const getCrmAnalyticsAndOccasions = async (tenantId, windowDays = 30) => {
  const [customers, orders] = await Promise.all([
    prisma.user.findMany({ where: { tenantId, role: 'user', deletedAt: null } }),
    prisma.pOSOrder.findMany({ where: { tenantId, status: { not: 'cancelled' } } })
  ]);

  const spendByCustomer = new Map();
  for (const o of orders) {
    if (!o.customerId) continue;
    const cur = spendByCustomer.get(o.customerId) || { totalSpend: 0, count: 0 };
    cur.totalSpend += Number(o.grandTotal || 0);
    cur.count += 1;
    spendByCustomer.set(o.customerId, cur);
  }

  const now = new Date();
  const upcomingOccasions = [];
  const segments = { VIP: [], Repeat: [], NewOrInactive: [] };

  for (const c of customers) {
    const stat = spendByCustomer.get(c.id) || { totalSpend: 0, count: 0 };
    const enriched = {
      id: c.id,
      name: c.name,
      phone: c.phone,
      whatsappOptIn: Boolean(c.whatsappOptIn),
      loyaltyTier: c.loyaltyTier || 'Silver',
      loyaltyPoints: c.loyaltyPoints || 0,
      clv: Number(stat.totalSpend.toFixed(2)),
      orderCount: stat.count
    };

    if (stat.totalSpend >= 200000 || c.loyaltyTier === 'Platinum') segments.VIP.push(enriched);
    else if (stat.count >= 2) segments.Repeat.push(enriched);
    else segments.NewOrInactive.push(enriched);

    for (const [label, dt] of [
      ['Birthday', c.dateOfBirth],
      ['Anniversary', c.anniversaryDate]
    ]) {
      if (!dt) continue;
      const d = new Date(dt);
      const nextOcc = new Date(now.getFullYear(), d.getMonth(), d.getDate());
      if (nextOcc < now) nextOcc.setFullYear(now.getFullYear() + 1);
      const diffDays = Math.ceil((nextOcc.getTime() - now.getTime()) / 86400000);
      if (diffDays <= windowDays) {
        upcomingOccasions.push({
          customerId: c.id,
          name: c.name,
          phone: c.phone,
          occasion: label,
          inDays: diffDays,
          whatsappOptIn: Boolean(c.whatsappOptIn)
        });
      }
    }
  }

  return { segments, upcomingOccasions };
};

module.exports = {
  createAppointment,
  listAppointments,
  updateAppointment,
  deleteAppointment,
  createComplaint,
  listComplaints,
  resolveComplaint,
  getCrmAnalyticsAndOccasions
};
