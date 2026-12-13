const prisma = require('../../config/prisma');
const ApiError = require('../../utils/ApiError');

const createVendor = async (vendorData, requesterRole, tenantId) => {
  if (!tenantId) throw ApiError.forbidden('Tenant context is required');

  const existingVendor = await prisma.vendor.findFirst({ where: { tenantId, phone: vendorData.phone } });
  if (existingVendor) {
    throw ApiError.badRequest('Vendor with this phone number already exists in your shop');
  }

  if (vendorData.email) {
    const existingEmail = await prisma.vendor.findFirst({ where: { tenantId, email: vendorData.email } });
    if (existingEmail) {
      throw ApiError.badRequest('Vendor with this email already exists in your shop');
    }
  }

  if (vendorData.vendorId) {
    const existingId = await prisma.vendor.findFirst({ where: { tenantId, vendorId: vendorData.vendorId } });
    if (existingId) {
      throw ApiError.badRequest('Vendor with this Vendor ID already exists');
    }
  }

  return await prisma.vendor.create({
    data: {
      tenantId,
      vendorId: vendorData.vendorId || null,
      name: vendorData.name,
      companyName: vendorData.companyName,
      contactPerson: vendorData.contactPerson || null,
      email: vendorData.email || null,
      phone: vendorData.phone,
      gstNumber: vendorData.gstin || vendorData.gstNumber,
      panNumber: vendorData.panNumber || null,
      category: vendorData.category || null,
      address: vendorData.address,
      bankDetails: vendorData.bankDetails || null,
      creditDays: vendorData.creditDays !== undefined ? Number(vendorData.creditDays) : 0,
      isActive: vendorData.isActive !== undefined ? vendorData.isActive : true
    }
  });
};

const getAllVendors = async (filters = {}, tenantId = null) => {
  const { page, limit, search, category } = filters;

  const where = {
    ...(tenantId ? { tenantId } : {}),
    isActive: true
  };
  if (category) where.category = category;
  if (search) {
    where.OR = [
      { name: { contains: search, mode: 'insensitive' } },
      { contactPerson: { contains: search, mode: 'insensitive' } },
      { phone: { contains: search } }
    ];
  }

  if (page && limit) {
    const pageNum = parseInt(page, 10);
    const limitNum = parseInt(limit, 10);
    const skip = (pageNum - 1) * limitNum;

    const [vendors, total] = await Promise.all([
      prisma.vendor.findMany({ where, orderBy: { name: 'asc' }, skip, take: limitNum }),
      prisma.vendor.count({ where })
    ]);

    return {
      items: vendors.map((v) => ({ ...v, gstin: v.gstNumber })),
      total,
      page: pageNum,
      pages: Math.ceil(total / limitNum)
    };
  }

  const vendors = await prisma.vendor.findMany({ where, orderBy: { name: 'asc' } });
  return vendors.map((vendor) => ({ ...vendor, gstin: vendor.gstNumber }));
};

const getVendorById = async (id, tenantId = null) => {
  const vendor = await prisma.vendor.findFirst({ where: { id, ...(tenantId ? { tenantId } : {}) } });
  if (!vendor) throw ApiError.notFound('Vendor not found');
  return { ...vendor, gstin: vendor.gstNumber };
};

const updateVendor = async (id, updateData, requesterRole, tenantId = null) => {
  const vendor = await prisma.vendor.findFirst({ where: { id, ...(tenantId ? { tenantId } : {}) } });
  if (!vendor) throw ApiError.notFound('Vendor not found');

  if (updateData.phone && updateData.phone !== vendor.phone) {
    const existingVendor = await prisma.vendor.findFirst({
      where: { tenantId: vendor.tenantId, phone: updateData.phone, id: { not: id } }
    });
    if (existingVendor) {
      throw ApiError.badRequest('Vendor with this phone number already exists');
    }
  }

  return await prisma.vendor.update({
    where: { id },
    data: {
      vendorId: updateData.vendorId !== undefined ? updateData.vendorId : undefined,
      name: updateData.name,
      companyName: updateData.companyName,
      contactPerson: updateData.contactPerson !== undefined ? updateData.contactPerson : undefined,
      email: updateData.email,
      phone: updateData.phone,
      gstNumber: updateData.gstin !== undefined ? updateData.gstin : updateData.gstNumber,
      panNumber: updateData.panNumber !== undefined ? updateData.panNumber : undefined,
      category: updateData.category !== undefined ? updateData.category : undefined,
      address: updateData.address,
      bankDetails: updateData.bankDetails !== undefined ? updateData.bankDetails : undefined,
      creditDays: updateData.creditDays !== undefined ? Number(updateData.creditDays) : undefined,
      isActive: updateData.isActive
    }
  });
};

const deleteVendor = async (id, tenantId = null) => {
  const vendor = await prisma.vendor.findFirst({ where: { id, ...(tenantId ? { tenantId } : {}) } });
  if (!vendor) throw ApiError.notFound('Vendor not found');

  return await prisma.vendor.update({
    where: { id },
    data: { isActive: false }
  });
};

module.exports = {
  createVendor,
  getAllVendors,
  getVendorById,
  updateVendor,
  deleteVendor
};
