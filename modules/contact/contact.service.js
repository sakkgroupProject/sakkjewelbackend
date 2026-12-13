const prisma = require('../../config/prisma');
const ApiError = require('../../utils/ApiError');

const submitInquiry = async (contactData, tenantId) => {
  if (!tenantId) throw ApiError.badRequest('Tenant context is required');
  return await prisma.contact.create({
    data: {
      tenantId,
      name: contactData.fullName || contactData.name || 'Unknown',
      email: contactData.email,
      phone: contactData.phone,
      subject: contactData.purpose || contactData.subject || 'General Inquiry',
      message: contactData.message
    }
  });
};

const getAllInquiries = async (filters = {}, tenantId) => {
  const where = { tenantId };
  const page = parseInt(filters.page, 10) || 1;
  const limit = parseInt(filters.limit, 10) || 10;

  if (filters.page && filters.limit) {
    const skip = (page - 1) * limit;
    const [items, total] = await Promise.all([
      prisma.contact.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit
      }),
      prisma.contact.count({ where })
    ]);
    return { items, total, page, pages: Math.ceil(total / limit) };
  }

  return await prisma.contact.findMany({
    where,
    orderBy: { createdAt: 'desc' }
  });
};

const deleteInquiry = async (id, tenantId) => {
  const existing = await prisma.contact.findFirst({ where: { id, tenantId } });
  if (!existing) throw ApiError.notFound('Inquiry not found');
  return await prisma.contact.delete({ where: { id: existing.id } });
};

module.exports = {
  submitInquiry,
  getAllInquiries,
  deleteInquiry
};
