const prisma = require('../../config/prisma');
const slugify = require('slugify');
const { uploadImage, deleteImage } = require('../../config/s3');
const ApiError = require('../../utils/ApiError');
const logger = require('../../utils/logger');

const getAllCategories = async (query = {}, tenantId = null) => {
  const where = { ...(tenantId ? { tenantId } : {}) };
  if (query.isActive !== undefined) {
    where.isActive = query.isActive === 'true' || query.isActive === true;
  }

  if (query.page && query.limit) {
    const page = parseInt(query.page, 10) || 1;
    const limit = parseInt(query.limit, 10) || 10;
    const skip = (page - 1) * limit;

    const [items, total] = await Promise.all([
      prisma.category.findMany({
        where,
        skip,
        take: limit,
        orderBy: [{ order: 'asc' }, { name: 'asc' }]
      }),
      prisma.category.count({ where })
    ]);
    return { items, total, page, limit };
  }

  return await prisma.category.findMany({
    where,
    orderBy: [{ order: 'asc' }, { name: 'asc' }]
  });
};

const getCategoryById = async (id, tenantId = null) => {
  const category = await prisma.category.findFirst({
    where: { id, ...(tenantId ? { tenantId } : {}) }
  });
  if (!category) throw ApiError.notFound('Category not found');
  return category;
};

const createCategory = async (categoryData, file, tenantId) => {
  if (!tenantId) throw ApiError.forbidden('Tenant context is required');
  const { description, order, isActive } = categoryData;
  const name = String(categoryData.name || '').trim();
  if (!name) throw ApiError.badRequest('Category name is required');
  const slug = slugify(name, { lower: true, strict: true });

  const existing = await prisma.category.findFirst({
    where: {
      tenantId,
      OR: [
        { name: { equals: name, mode: 'insensitive' } },
        { slug: { equals: slug, mode: 'insensitive' } }
      ]
    }
  });
  if (existing) throw ApiError.conflict('Category already exists');

  let imageUrl = null;
  let imagePublicId = null;

  if (file) {
    const uploadResult = await uploadImage(file.path, `tenants/${tenantId}/categories`);
    imageUrl = uploadResult.url;
    imagePublicId = uploadResult.public_id;
  }

  const category = await prisma.category.create({
    data: {
      tenantId,
      name,
      slug,
      description,
      order: order !== undefined ? Number(order) : 0,
      isActive: isActive !== undefined ? isActive === 'true' || isActive === true : true,
      imageUrl,
      imagePublicId
    }
  });

  logger.info(`Category created: ${category.name} (tenant: ${tenantId})`);
  return category;
};

const updateCategory = async (id, categoryData, file, tenantId) => {
  const category = await prisma.category.findFirst({ where: { id, tenantId } });
  if (!category) throw ApiError.notFound('Category not found');

  const dataToUpdate = {};

  if (categoryData.name && categoryData.name !== category.name) {
    const existing = await prisma.category.findFirst({
      where: { tenantId, name: categoryData.name, id: { not: id } }
    });
    if (existing) throw ApiError.conflict('Category name already exists');
    dataToUpdate.name = categoryData.name;
    dataToUpdate.slug = slugify(categoryData.name, { lower: true });
  }

  if (categoryData.description !== undefined) dataToUpdate.description = categoryData.description;
  if (categoryData.order !== undefined) dataToUpdate.order = Number(categoryData.order);
  if (categoryData.isActive !== undefined) {
    dataToUpdate.isActive = categoryData.isActive === 'true' || categoryData.isActive === true;
  }

  if (file) {
    if (category.imagePublicId) {
      await deleteImage(category.imagePublicId);
    }
    const uploadResult = await uploadImage(file.path, `tenants/${tenantId}/categories`);
    dataToUpdate.imageUrl = uploadResult.url;
    dataToUpdate.imagePublicId = uploadResult.public_id;
  } else if (categoryData.removeImage === 'true' && category.imagePublicId) {
    await deleteImage(category.imagePublicId);
    dataToUpdate.imageUrl = null;
    dataToUpdate.imagePublicId = null;
  }

  const updatedCategory = await prisma.category.update({
    where: { id },
    data: dataToUpdate
  });

  return updatedCategory;
};

const deleteCategory = async (id, tenantId) => {
  const category = await prisma.category.findFirst({ where: { id, tenantId } });
  if (!category) throw ApiError.notFound('Category not found');
  if (category.imagePublicId) {
    await deleteImage(category.imagePublicId);
  }
  await prisma.category.delete({ where: { id } });
  return { success: true };
};

module.exports = {
  getAllCategories,
  getCategoryById,
  createCategory,
  updateCategory,
  deleteCategory
};
