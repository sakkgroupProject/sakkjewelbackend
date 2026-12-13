const crypto = require('crypto');
const prisma = require('../../config/prisma');
const ApiError = require('../../utils/ApiError');
const { cacheHelper } = require('../../config');
const { CACHE_KEYS, CACHE_TTL, USER_ROLES } = require('../../utils/constants');
const { uploadImage, deleteImage } = require('../../config/s3');
const logger = require('../../utils/logger');
const { hashPassword } = require('../../utils/hash');

// Staff / Employee roles that must NEVER be returned in customer searches or POS billing lookups
const EMPLOYEE_ROLES = [
  USER_ROLES.SUPER_ADMIN,
  USER_ROLES.BUSINESS_OWNER,
  USER_ROLES.TENANT_ADMIN,
  USER_ROLES.ADMIN,
  USER_ROLES.BRANCH_MANAGER,
  USER_ROLES.STORE_MANAGER,
  USER_ROLES.ACCOUNTANT,
  USER_ROLES.CASHIER,
  USER_ROLES.SALES_EXECUTIVE,
  USER_ROLES.SALES_STAFF,
  USER_ROLES.INVENTORY_MANAGER,
  USER_ROLES.INVENTORY_STAFF,
  USER_ROLES.PURCHASE_MANAGER,
  USER_ROLES.CUSTOMER_SUPPORT,
  USER_ROLES.MARKETING_EXECUTIVE,
  USER_ROLES.ACCOUNTS_FINANCE,
  'staff',
  'employee'
];

const getUser = async (userId) => {
  const cachedUser = await cacheHelper.get(`${CACHE_KEYS.USER}${userId}`);
  if (cachedUser) {
    return typeof cachedUser === 'string' ? JSON.parse(cachedUser) : cachedUser;
  }

  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: {
      addresses: true,
      cartItems: { include: { product: true } },
      wishlist: { include: { product: true } }
    }
  });

  if (!user) throw ApiError.notFound('User not found');

  const userJson = { ...user };
  delete userJson.password;
  delete userJson.refreshToken;

  await cacheHelper.set(`${CACHE_KEYS.USER}${userId}`, JSON.stringify(userJson), CACHE_TTL.MEDIUM);
  return userJson;
};

const getUserByPhone = async (phone, tenantId) => {
  if (!phone) throw ApiError.badRequest('Phone number is required');
  if (!tenantId) throw ApiError.forbidden('Tenant context is required');

  const user = await prisma.user.findFirst({
    where: { tenantId, phone },
    include: { addresses: true }
  });
  if (!user || user.deletedAt || EMPLOYEE_ROLES.includes(user.role) || (user.role !== 'user' && user.role !== 'customer')) {
    throw ApiError.notFound('Customer not found');
  }

  const recentOrders = await prisma.pOSOrder.findMany({
    where: { customerId: user.id, tenantId },
    orderBy: { createdAt: 'desc' },
    take: 50,
    include: {
      items: {
        include: { product: true }
      }
    }
  });

  const mappedOrders = recentOrders.map(order => ({
    ...order,
    items: order.items.map(item => ({
      ...item,
      name: item.product?.name || 'Item'
    }))
  }));

  const userJson = { ...user };
  delete userJson.password;
  delete userJson.refreshToken;

  return { ...userJson, recentOrders: mappedOrders };
};

const searchCustomers = async (query, limit = 10, tenantId = null) => {
  if (!query || !query.trim()) return [];
  if (!tenantId) throw ApiError.forbidden('Tenant context is required');

  const clean = query.trim();
  return await prisma.user.findMany({
    where: {
      tenantId,
      deletedAt: null,
      role: {
        notIn: EMPLOYEE_ROLES,
        in: ['user', 'customer']
      },
      OR: [
        { phone: { contains: clean, mode: 'insensitive' } },
        { name: { contains: clean, mode: 'insensitive' } },
        { email: { contains: clean, mode: 'insensitive' } },
        { panNumber: { contains: clean, mode: 'insensitive' } }
      ]
    },
    take: limit,
    select: {
      id: true,
      name: true,
      phone: true,
      email: true,
      role: true,
      panNumber: true,
      gstNumber: true,
      loyaltyPoints: true,
      loyaltyTier: true,
      outstandingBalance: true,
      creditLimit: true,
      addresses: true
    }
  });
};

const createQuickCustomer = async (customerData, tenantId, homeBranchId = null) => {
  const { name, phone, email, addresses, panNumber, gstNumber, panId } = customerData;
  if (!phone) throw ApiError.badRequest('Phone is required');
  if (!tenantId) throw ApiError.forbidden('Tenant context is required');

  const existingUser = await prisma.user.findFirst({ where: { tenantId, phone } });
  if (existingUser) throw ApiError.badRequest('Customer with this phone already exists in your shop');

  const randomPassword = crypto.randomBytes(12).toString('hex');
  const hashedPassword = await hashPassword(randomPassword);

  const addressData = addresses && addresses.length > 0 ? {
    create: addresses.map(addr => ({
      ...addr,
      type: addr.type || 'home',
      country: addr.country || 'India',
      isDefault: addr.isDefault || false
    }))
  } : undefined;

  const user = await prisma.user.create({
    data: {
      tenantId,
      homeBranchId: homeBranchId || null,
      name: name || 'Walk-in Customer',
      phone,
      email: email || null,
      panNumber: panNumber || panId || null,
      gstNumber: gstNumber || null,
      password: hashedPassword,
      role: 'user',
      isPhoneVerified: true,
      addresses: addressData
    },
    include: { addresses: true }
  });

  const userJson = { ...user };
  delete userJson.password;
  delete userJson.refreshToken;

  return userJson;
};

const updateProfile = async (userId, updateData) => {
  const allowedUpdates = ['name', 'email'];
  const data = {};

  Object.keys(updateData).forEach(key => {
    if (allowedUpdates.includes(key)) {
      data[key] = updateData[key];
    }
  });

  const user = await prisma.user.update({
    where: { id: userId },
    data
  });

  await cacheHelper.del(`${CACHE_KEYS.USER}${userId}`);
  logger.info(`Profile updated for user: ${userId}`);

  const userJson = { ...user };
  delete userJson.password;
  delete userJson.refreshToken;
  return userJson;
};

const uploadProfileImage = async (userId, filePath) => {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw ApiError.notFound('User not found');

  if (user.profileImagePublicId) {
    await deleteImage(user.profileImagePublicId);
  }

  const folder = user.tenantId ? `tenants/${user.tenantId}/profile-images` : 'profile-images';
  const result = await uploadImage(filePath, folder);

  const updatedUser = await prisma.user.update({
    where: { id: userId },
    data: {
      profileImageUrl: result.url,
      profileImagePublicId: result.public_id
    }
  });

  await cacheHelper.del(`${CACHE_KEYS.USER}${userId}`);

  const userJson = { ...updatedUser };
  delete userJson.password;
  delete userJson.refreshToken;
  return userJson;
};

const addAddress = async (userId, addressData) => {
  if (addressData.isDefault) {
    await prisma.address.updateMany({ where: { userId }, data: { isDefault: false } });
  }

  const address = await prisma.address.create({
    data: { ...addressData, userId }
  });

  await cacheHelper.del(`${CACHE_KEYS.USER}${userId}`);
  return address;
};

const getAddresses = async (userId) => {
  return await prisma.address.findMany({ where: { userId } });
};

const updateAddress = async (userId, addressId, addressData) => {
  if (addressData.isDefault) {
    await prisma.address.updateMany({ where: { userId }, data: { isDefault: false } });
  }

  const address = await prisma.address.update({
    where: { id: addressId, userId },
    data: addressData
  });

  await cacheHelper.del(`${CACHE_KEYS.USER}${userId}`);
  return address;
};

const deleteAddress = async (userId, addressId) => {
  await prisma.address.delete({ where: { id: addressId, userId } });
  await cacheHelper.del(`${CACHE_KEYS.USER}${userId}`);
  return { success: true };
};

const getCart = async (userId) => {
  return await prisma.cartItem.findMany({
    where: { userId },
    include: {
      product: {
        include: { images: true, metalDetails: true }
      }
    }
  });
};

const addToCart = async (userId, productId, quantity) => {
  const q = quantity || 1;
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { tenantId: true } });
  const product = await prisma.product.findFirst({
    where: { id: productId, ...(user?.tenantId ? { tenantId: user.tenantId } : {}) }
  });
  if (!product) throw ApiError.notFound('Product not found');
  if (product.internalState === 'IN_REPAIR') {
    throw ApiError.badRequest('This product is currently under repair / workshop maintenance and cannot be added to cart.');
  }

  await prisma.cartItem.upsert({
    where: { userId_productId: { userId, productId } },
    update: { quantity: { increment: q } },
    create: { userId, productId, quantity: q }
  });

  await cacheHelper.del(`${CACHE_KEYS.CART}${userId}`);
  return await getCart(userId);
};

const updateCartItem = async (userId, productId, quantity) => {
  if (quantity <= 0) return removeFromCart(userId, productId);

  await prisma.cartItem.update({
    where: { userId_productId: { userId, productId } },
    data: { quantity }
  });

  await cacheHelper.del(`${CACHE_KEYS.CART}${userId}`);
  return await getCart(userId);
};

const removeFromCart = async (userId, productId) => {
  await prisma.cartItem.delete({
    where: { userId_productId: { userId, productId } }
  }).catch(() => null);

  await cacheHelper.del(`${CACHE_KEYS.CART}${userId}`);
  return await getCart(userId);
};

const clearCart = async (userId) => {
  await prisma.cartItem.deleteMany({ where: { userId } });
  await cacheHelper.del(`${CACHE_KEYS.CART}${userId}`);
  return [];
};

const getWishlist = async (userId) => {
  return await prisma.wishlistItem.findMany({
    where: { userId },
    include: {
      product: {
        include: { images: true, metalDetails: true }
      }
    }
  });
};

const addToWishlist = async (userId, productId) => {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { tenantId: true } });
  const product = await prisma.product.findFirst({
    where: { id: productId, ...(user?.tenantId ? { tenantId: user.tenantId } : {}) }
  });
  if (!product) throw ApiError.notFound('Product not found');

  await prisma.wishlistItem.upsert({
    where: { userId_productId: { userId, productId } },
    update: {},
    create: { userId, productId }
  });

  await cacheHelper.del(`${CACHE_KEYS.WISHLIST}${userId}`);
  return await getWishlist(userId);
};

const removeFromWishlist = async (userId, productId) => {
  await prisma.wishlistItem.delete({
    where: { userId_productId: { userId, productId } }
  }).catch(() => null);

  await cacheHelper.del(`${CACHE_KEYS.WISHLIST}${userId}`);
  return await getWishlist(userId);
};

const clearWishlist = async (userId) => {
  await prisma.wishlistItem.deleteMany({ where: { userId } });
  await cacheHelper.del(`${CACHE_KEYS.WISHLIST}${userId}`);
  return [];
};

const deleteAccount = async (userId) => {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw ApiError.notFound('User not found');

  if (user.profileImagePublicId) {
    await deleteImage(user.profileImagePublicId);
  }

  await prisma.user.update({
    where: { id: userId },
    data: { isActive: false, deletedAt: new Date() }
  });
  await cacheHelper.del(`${CACHE_KEYS.USER}${userId}`);

  logger.info(`Account deleted for user: ${userId}`);
  return { success: true };
};

const getLoyaltyInfo = async (userId) => {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { loyaltyPoints: true, loyaltyTier: true }
  });
  if (!user) throw ApiError.notFound('User not found');
  return user;
};

const updateFcmToken = async (userId, fcmToken) => {
  const user = await prisma.user.update({
    where: { id: userId },
    data: { fcmToken }
  });

  await cacheHelper.del(`${CACHE_KEYS.USER}${userId}`);

  const userJson = { ...user };
  delete userJson.password;
  delete userJson.refreshToken;
  return userJson;
};

module.exports = {
  getUser,
  getUserByPhone,
  searchCustomers,
  createQuickCustomer,
  updateProfile,
  uploadProfileImage,
  addAddress,
  updateAddress,
  deleteAddress,
  getCart,
  addToCart,
  getAddresses,
  updateCartItem,
  removeFromCart,
  clearCart,
  getWishlist,
  addToWishlist,
  removeFromWishlist,
  clearWishlist,
  deleteAccount,
  getLoyaltyInfo,
  updateFcmToken
};
