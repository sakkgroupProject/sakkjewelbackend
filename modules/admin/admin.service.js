const crypto = require('crypto');
const prisma = require('../../config/prisma');
const { Prisma } = require('@prisma/client');
const fs = require('fs');
const csv = require('csv-parser');
const { Parser } = require('json2csv');
const ApiError = require('../../utils/ApiError');
const logger = require('../../utils/logger');
const inventoryService = require('../product/inventory.service');
const { USER_ROLES } = require('../../utils/constants');
const { sendEmail } = require('../../jobs/email.job');
const { notifyOrderStatus } = require('../../jobs/orderStatus.job');
const { generateEmployeeWelcomeEmail } = require('../../utils/emailTemplates');

const sanitizeUser = (u) => {
  if (!u) return u;
  const { password: _, refreshToken: __, ...safe } = u;
  return safe;
};

const getDashboardStats = async (shopId = null, tenantId = null, branchId = null) => {
  if (!tenantId) throw ApiError.forbidden('Tenant context is required');

  const totalUsers = await prisma.user.count({ where: { tenantId, role: 'user', deletedAt: null } });

  const productWhere = { tenantId, deletedAt: null };
  if (shopId && shopId !== 'all') {
    productWhere.shopId = shopId;
  }

  const totalProducts = await prisma.product.count({ where: productWhere });

  const inStoreProducts = await prisma.product.count({
    where: {
      ...productWhere,
      sakkjewelworld: false,
      makeForOrder: false,
      NOT: { internalState: 'IN_REPAIR' }
    }
  });

  const repairProducts = await prisma.product.count({
    where: {
      ...productWhere,
      internalState: 'IN_REPAIR'
    }
  });

  const posFilter = { tenantId, ...(branchId ? { storeId: branchId } : {}) };
  const orderFilter = { tenantId, ...(branchId ? { storeId: branchId } : {}) };

  const [totalOnlineOrders, pendingOrders, totalPosOrders, onlineRev, posRev, topProducts] = await Promise.all([
    prisma.order.count({ where: orderFilter }),
    prisma.order.count({ where: { ...orderFilter, orderStatus: 'pending' } }),
    prisma.pOSOrder.count({ where: posFilter }),
    prisma.order.aggregate({
      where: { ...orderFilter, paymentStatus: { in: ['completed', 'COMPLETED'] } },
      _sum: { grandTotal: true }
    }),
    prisma.pOSOrder.aggregate({
      where: { ...posFilter, status: { in: ['completed', 'COMPLETED'] } },
      _sum: { grandTotal: true }
    }),
    prisma.product.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { sales: 'desc' },
      take: 5,
      include: { images: true }
    })
  ]);

  const onlineTotal = Number(onlineRev._sum.grandTotal || 0);
  const posTotal = Number(posRev._sum.grandTotal || 0);
  const totalRevenue = onlineTotal + posTotal;
  const totalOrders = totalOnlineOrders + totalPosOrders;

  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const [todayOnline, todayPos] = await Promise.all([
    prisma.order.aggregate({
      where: { ...orderFilter, paymentStatus: { in: ['completed', 'COMPLETED'] }, createdAt: { gte: today } },
      _sum: { grandTotal: true }
    }),
    prisma.pOSOrder.aggregate({
      where: { ...posFilter, status: { in: ['completed', 'COMPLETED'] }, createdAt: { gte: today } },
      _sum: { grandTotal: true }
    })
  ]);

  const todayRevenue = Number(todayOnline._sum.grandTotal || 0) + Number(todayPos._sum.grandTotal || 0);

  return {
    totalUsers,
    totalProducts,
    inStoreProducts,
    repairProducts,
    totalOrders,
    pendingOrders,
    totalRevenue,
    todayRevenue,
    averageOrderValue: totalOrders > 0 ? totalRevenue / totalOrders : 0,
    topProducts,
    channelSplit: [
      { _id: 'pos', total: posTotal, count: totalPosOrders },
      { _id: 'online', total: onlineTotal, count: totalOnlineOrders }
    ]
  };
};

const adjustLoyaltyPoints = async (userId, points, reason = 'Admin Adjustment', tenantId = null) => {
  const user = await prisma.user.findFirst({ where: { id: userId, ...(tenantId ? { tenantId } : {}) } });
  if (!user) throw ApiError.notFound('User not found');

  const newPoints = (user.loyaltyPoints || 0) + Number(points);
  const updatedUser = await prisma.user.update({
    where: { id: userId },
    data: { loyaltyPoints: newPoints }
  });

  logger.info(`Admin adjusted points for ${userId}: ${points} points. Reason: ${reason}`);
  return sanitizeUser(updatedUser);
};

const getAllOrders = async (filters = {}, options = {}) => {
  const { page = 1, limit = 20 } = options;
  const skip = (page - 1) * limit;

  const { source, tenantId, search, ...prismaFilters } = filters;
  const baseScope = tenantId ? { tenantId } : {};

  let finalOrders = [];
  let total = 0;

  const onlineFilters = { ...baseScope, ...prismaFilters };
  const posFilters = { ...baseScope, ...prismaFilters };

  if (prismaFilters.orderStatus) {
    posFilters.status = prismaFilters.orderStatus;
    delete posFilters.orderStatus;
  }
  if (posFilters.shop_id) {
    posFilters.storeId = posFilters.shop_id;
    delete posFilters.shop_id;
  }
  if (onlineFilters.shop_id) {
    delete onlineFilters.shop_id;
  }

  if (search) {
    onlineFilters.OR = [
      { orderNumber: { contains: search, mode: 'insensitive' } },
      { user: { name: { contains: search, mode: 'insensitive' } } },
      { user: { phone: { contains: search, mode: 'insensitive' } } }
    ];
    posFilters.OR = [
      { orderNumber: { contains: search, mode: 'insensitive' } },
      { customer: { name: { contains: search, mode: 'insensitive' } } },
      { customer: { phone: { contains: search, mode: 'insensitive' } } }
    ];
  }

  if (source === 'pos') {
    const posOrders = await prisma.pOSOrder.findMany({
      where: posFilters,
      include: {
        customer: { select: { name: true, phone: true, email: true } },
        items: { include: { product: { include: { images: true, metalDetails: true, stoneDetails: true } } } },
        store: true
      },
      orderBy: { createdAt: 'desc' },
      skip,
      take: Number(limit)
    });
    total = await prisma.pOSOrder.count({ where: posFilters });

    finalOrders = posOrders.map((po) => ({
      ...po,
      source: 'pos',
      orderStatus: po.status,
      paymentStatus: 'paid',
      user: po.customer,
      shop_id: po.store?.name || po.storeId
    }));
  } else if (source === 'online') {
    const orders = await prisma.order.findMany({
      where: onlineFilters,
      include: {
        user: { select: { name: true, phone: true, email: true } },
        items: { include: { product: { include: { images: true, metalDetails: true, stoneDetails: true } } } }
      },
      orderBy: { createdAt: 'desc' },
      skip,
      take: Number(limit)
    });
    total = await prisma.order.count({ where: onlineFilters });
    finalOrders = orders.map((o) => ({ ...o, source: 'online' }));
  } else {
    const fetchLimit = skip + Number(limit);
    const [onlineOrders, posOrdersRaw] = await Promise.all([
      prisma.order.findMany({
        where: onlineFilters,
        include: {
          user: { select: { name: true, phone: true, email: true } },
          items: { include: { product: { include: { images: true, metalDetails: true, stoneDetails: true } } } }
        },
        orderBy: { createdAt: 'desc' },
        take: fetchLimit
      }),
      prisma.pOSOrder.findMany({
        where: posFilters,
        include: {
          customer: { select: { name: true, phone: true, email: true } },
          items: { include: { product: { include: { images: true, metalDetails: true, stoneDetails: true } } } },
          store: true
        },
        orderBy: { createdAt: 'desc' },
        take: fetchLimit
      })
    ]);

    const mappedOnline = onlineOrders.map((o) => ({ ...o, source: 'online' }));
    const mappedPos = posOrdersRaw.map((po) => ({
      ...po,
      source: 'pos',
      orderStatus: po.status,
      paymentStatus: 'paid',
      user: po.customer,
      shop_id: po.store?.name || po.storeId
    }));

    const combined = [...mappedOnline, ...mappedPos].sort((a, b) => b.createdAt - a.createdAt);
    finalOrders = combined.slice(skip, skip + Number(limit));

    const [onlineCount, posCount] = await Promise.all([
      prisma.order.count({ where: onlineFilters }),
      prisma.pOSOrder.count({ where: posFilters })
    ]);
    total = onlineCount + posCount;
  }

  return { orders: finalOrders, total, page, limit };
};

const updateOrderStatus = async (orderId, status, note = '', tenantId = null, performedBy = null) => {
  const order = await prisma.order.findFirst({ where: { id: orderId, ...(tenantId ? { tenantId } : {}) } });
  if (order) {
    const updatedOrder = await prisma.order.update({
      where: { id: orderId },
      data: { orderStatus: status }
    });
    notifyOrderStatus(orderId, status).catch((e) =>
      logger.warn(`Admin status notify failed: ${e.message}`)
    );
    return updatedOrder;
  }

  const posOrder = await prisma.pOSOrder.findFirst({ where: { id: orderId, ...(tenantId ? { tenantId } : {}) } });
  if (posOrder) {
    const updatedPosOrder = await prisma.pOSOrder.update({
      where: { id: orderId },
      data: { status: status.toLowerCase(), notes: note || posOrder.notes }
    });

    if (['cancelled', 'refunded'].includes(status.toLowerCase()) && !['cancelled', 'refunded'].includes(posOrder.status.toLowerCase())) {
      const posItems = await prisma.pOSOrderItem.findMany({ where: { posOrderId: orderId } });
      for (const item of posItems) {
        await inventoryService.updateStock(item.productId, item.quantity, {
          type: 'refund',
          action: 'POS_RETURN',
          referenceId: orderId,
          performedBy: performedBy || posOrder.staffId,
          tenantId: posOrder.tenantId,
          storeId: posOrder.storeId,
          notes: `POS Order ${status}`
        });
      }
    }
    return { ...updatedPosOrder, source: 'pos', orderStatus: updatedPosOrder.status };
  }
  throw ApiError.notFound('Order not found');
};

const getAllUsers = async (filters = {}, options = {}) => {
  const { page = 1, limit = 20 } = options;
  const skip = (Number(page) - 1) * Number(limit);

  const where = { ...filters, deletedAt: null };

  const [users, total] = await Promise.all([
    prisma.user.findMany({
      where,
      select: {
        id: true,
        tenantId: true,
        homeBranchId: true,
        name: true,
        phone: true,
        email: true,
        role: true,
        isActive: true,
        isPhoneVerified: true,
        isEmailVerified: true,
        createdAt: true,
        lastLogin: true,
        memberships: {
          where: { ...(filters.tenantId ? { tenantId: filters.tenantId } : {}) },
          select: {
            id: true,
            roleCode: true,
            primaryBranchId: true,
            authorizedBranchIds: true,
            canAccessAllBranches: true,
            canApproveManagementOtp: true,
            maxDiscountAmount: true,
            isActive: true
          }
        }
      },
      orderBy: { createdAt: 'desc' },
      skip,
      take: Number(limit)
    }),
    prisma.user.count({ where })
  ]);

  return { users, total, page: Number(page), limit: Number(limit) };
};

const getUserDetails = async (userId, tenantId = null) => {
  const user = await prisma.user.findFirst({
    where: { id: userId, ...(tenantId ? { tenantId } : {}) },
    include: {
      addresses: true,
      memberships: true
    }
  });
  if (!user) throw ApiError.notFound('User not found');

  const [orders, posOrders, wishlistItems] = await Promise.all([
    prisma.order.findMany({
      where: { userId, ...(tenantId ? { tenantId } : {}) },
      include: { items: { include: { product: true } } }
    }),
    prisma.pOSOrder.findMany({
      where: { customerId: userId, ...(tenantId ? { tenantId } : {}) },
      include: { items: { include: { product: true } } }
    }),
    prisma.wishlistItem.count({ where: { userId } })
  ]);

  const combined = [...orders, ...posOrders].sort((a, b) => b.createdAt - a.createdAt);
  const totalOrders = combined.length;
  const totalSpent = combined.reduce((acc, order) => acc + Number(order.grandTotal || 0), 0);
  const lastOrder = combined.length > 0 ? combined[0].createdAt : null;

  return {
    ...sanitizeUser(user),
    totalOrders,
    totalSpent,
    wishlistItems,
    lastOrder,
    joinedDate: user.createdAt,
    addresses: user.addresses || [],
    orders: combined
  };
};

const createEmployee = async (employeeData, requesterRole, tenantId, defaultBranchId = null) => {
  const {
    phone,
    email,
    name,
    role,
    password,
    primaryBranchId,
    authorizedBranchIds = [],
    canAccessAllBranches = false,
    canApproveManagementOtp = false,
    maxDiscountAmount
  } = employeeData;

  if (!tenantId) throw ApiError.forbidden('Tenant context is required');
  if (!name || !email || !phone || !password) {
    throw ApiError.badRequest('Name, Phone, Email, and Password are required for creating an employee.');
  }

  const existingUser = await prisma.user.findFirst({
    where: {
      tenantId,
      OR: [{ phone }, { email: email.toLowerCase() }]
    }
  });
  if (existingUser) {
    throw ApiError.badRequest('User with this phone or email already exists in your shop');
  }

  const bcrypt = require('bcryptjs');
  const hashedPassword = await bcrypt.hash(password, 10);
  const resolvedRole = role || USER_ROLES.CASHIER;
  const resolvedPrimaryBranch = primaryBranchId || defaultBranchId || null;

  const branchIds = Array.from(
    new Set([
      ...(Array.isArray(authorizedBranchIds) ? authorizedBranchIds : []),
      ...(resolvedPrimaryBranch ? [resolvedPrimaryBranch] : [])
    ])
  );

  const employee = await prisma.$transaction(async (tx) => {
    const user = await tx.user.create({
      data: {
        tenantId,
        homeBranchId: resolvedPrimaryBranch,
        phone,
        email: email.toLowerCase(),
        name,
        password: hashedPassword,
        role: resolvedRole,
        isPhoneVerified: true,
        isEmailVerified: true,
        isActive: true
      }
    });

    await tx.tenantMembership.create({
      data: {
        tenantId,
        userId: user.id,
        roleCode: resolvedRole,
        primaryBranchId: resolvedPrimaryBranch,
        authorizedBranchIds: branchIds,
        canAccessAllBranches: Boolean(
          canAccessAllBranches || ['business_owner', 'tenant_admin', 'admin', 'super_admin'].includes(resolvedRole)
        ),
        canApproveManagementOtp: Boolean(
          canApproveManagementOtp || ['business_owner', 'tenant_admin', 'admin', 'branch_manager', 'store_manager'].includes(resolvedRole)
        ),
        maxDiscountAmount: maxDiscountAmount !== undefined ? Number(maxDiscountAmount) : null,
        isActive: true
      }
    });

    return user;
  });

  const loginUrl = process.env.POS_URL || process.env.FRONTEND_URL || '';
  const emailContent = generateEmployeeWelcomeEmail(employee, password, loginUrl);

  if (employee.email) {
    sendEmail({
      to: employee.email,
      emailType: 'ops',
      subject: emailContent.subject,
      text: emailContent.text,
      html: emailContent.html
    }).catch(() => {});
  }

  return sanitizeUser(employee);
};

const updateEmployee = async (userId, updateData, requesterRole, tenantId) => {
  const targetUser = await prisma.user.findFirst({ where: { id: userId, tenantId } });
  if (!targetUser) throw ApiError.notFound('Employee not found');

  const {
    phone,
    email,
    name,
    role,
    password,
    primaryBranchId,
    authorizedBranchIds,
    canAccessAllBranches,
    canApproveManagementOtp,
    maxDiscountAmount
  } = updateData;

  const updateFields = {};

  if (phone && phone !== targetUser.phone) {
    const phoneExists = await prisma.user.findFirst({ where: { tenantId, phone, id: { not: userId } } });
    if (phoneExists) throw ApiError.badRequest('Phone number already in use in your shop');
    updateFields.phone = phone;
  }

  if (email && email.toLowerCase() !== targetUser.email) {
    const emailExists = await prisma.user.findFirst({
      where: { tenantId, email: email.toLowerCase(), id: { not: userId } }
    });
    if (emailExists) throw ApiError.badRequest('Email already in use in your shop');
    updateFields.email = email.toLowerCase();
  }

  if (name) updateFields.name = name;
  if (role) updateFields.role = role;
  if (primaryBranchId !== undefined) updateFields.homeBranchId = primaryBranchId;

  if (password) {
    const bcrypt = require('bcryptjs');
    updateFields.password = await bcrypt.hash(password, 10);
  }

  const updatedUser = await prisma.$transaction(async (tx) => {
    const u = await tx.user.update({
      where: { id: userId },
      data: updateFields
    });

    const membershipUpdate = {};
    if (role) membershipUpdate.roleCode = role;
    if (primaryBranchId !== undefined) membershipUpdate.primaryBranchId = primaryBranchId;
    if (authorizedBranchIds !== undefined) membershipUpdate.authorizedBranchIds = authorizedBranchIds;
    if (canAccessAllBranches !== undefined) membershipUpdate.canAccessAllBranches = Boolean(canAccessAllBranches);
    if (canApproveManagementOtp !== undefined) membershipUpdate.canApproveManagementOtp = Boolean(canApproveManagementOtp);
    if (maxDiscountAmount !== undefined) membershipUpdate.maxDiscountAmount = maxDiscountAmount === null ? null : Number(maxDiscountAmount);

    if (Object.keys(membershipUpdate).length > 0) {
      await tx.tenantMembership.updateMany({
        where: { tenantId, userId },
        data: membershipUpdate
      });
    }
    return u;
  });

  return sanitizeUser(updatedUser);
};

const toggleUserStatus = async (userId, requesterRole, tenantId) => {
  const user = await prisma.user.findFirst({ where: { id: userId, tenantId } });
  if (!user) throw ApiError.notFound('User not found');

  const updatedUser = await prisma.$transaction(async (tx) => {
    const nextActive = !user.isActive;
    const u = await tx.user.update({
      where: { id: userId },
      data: { isActive: nextActive }
    });
    await tx.tenantMembership.updateMany({
      where: { tenantId, userId },
      data: { isActive: nextActive, terminatedAt: nextActive ? null : new Date() }
    });
    return u;
  });

  return sanitizeUser(updatedUser);
};

const updateUserRole = async (userId, role, requesterRole, tenantId) => {
  const targetUser = await prisma.user.findFirst({ where: { id: userId, tenantId } });
  if (!targetUser) throw ApiError.notFound('User not found');

  const updatedUser = await prisma.$transaction(async (tx) => {
    const u = await tx.user.update({ where: { id: userId }, data: { role } });
    await tx.tenantMembership.updateMany({
      where: { tenantId, userId },
      data: { roleCode: role }
    });
    return u;
  });

  return sanitizeUser(updatedUser);
};

const deleteUser = async (userId, requesterRole, tenantId) => {
  const user = await prisma.user.findFirst({ where: { id: userId, tenantId } });
  if (!user) throw ApiError.notFound('User not found');

  await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: userId },
      data: { isActive: false, deletedAt: new Date() }
    });
    await tx.tenantMembership.updateMany({
      where: { tenantId, userId },
      data: { isActive: false, terminatedAt: new Date() }
    });
  });

  return { message: 'User access revoked and historical records preserved' };
};

const getStockAnalytics = async (tenantId, shopCode = null) => {
  const baseWhere = {
    tenantId,
    deletedAt: null,
    sakkjewelworld: false,
    ...(shopCode ? { shopId: shopCode } : {}),
    NOT: { internalState: 'IN_REPAIR' }
  };

  const stats = await prisma.product.aggregate({
    where: baseWhere,
    _sum: { stock: true }
  });

  const allActiveProducts = await prisma.product.findMany({
    where: baseWhere,
    select: {
      stock: true,
      finalPrice: true,
      category: { select: { id: true, name: true } }
    }
  });

  let totalValue = 0;
  const catMap = {};
  for (const p of allActiveProducts) {
    const qty = Number(p.stock || 0);
    const val = qty * Number(p.finalPrice || 0);
    totalValue += val;
    const catId = p.category?.id || 'uncategorized';
    const catName = p.category?.name || 'Unknown';
    if (!catMap[catId]) catMap[catId] = { categoryId: catId, name: catName, count: 0, value: 0 };
    catMap[catId].count += qty;
    catMap[catId].value += val;
  }

  const [lowStockCount, repairCount, dispatchedOrders] = await Promise.all([
    prisma.product.count({ where: { ...baseWhere, stock: { lt: 5 } } }),
    prisma.product.count({ where: { tenantId, internalState: 'IN_REPAIR', deletedAt: null, sakkjewelworld: false } }),
    prisma.order.count({ where: { tenantId, orderStatus: { in: ['shipped', 'delivered'] } } })
  ]);

  const diamondStoneFilter = {
    AND: [
      { rate: { gt: 0 } },
      { stoneType: { equals: 'Diamond', mode: 'insensitive' } }
    ]
  };

  const [goldProducts, diamondProducts] = await Promise.all([
    prisma.product.findMany({
      where: {
        ...baseWhere,
        metalDetails: { metalType: { in: ['Gold', 'gold'] } },
        stoneDetails: { none: diamondStoneFilter }
      },
      select: { stock: true, finalPrice: true, category: { select: { id: true, name: true } } }
    }),
    prisma.product.findMany({
      where: {
        ...baseWhere,
        metalDetails: { metalType: { in: ['Gold', 'gold', 'Platinum', 'platinum'] } },
        stoneDetails: { some: diamondStoneFilter }
      },
      select: { stock: true, finalPrice: true, category: { select: { id: true, name: true } } }
    })
  ]);

  const aggregateByCategory = (products) => {
    const map = {};
    for (const p of products) {
      const catId = p.category?.id || 'uncategorized';
      const catName = p.category?.name || 'Unknown';
      if (!map[catId]) map[catId] = { categoryId: catId, name: catName, count: 0, value: 0 };
      map[catId].count += Number(p.stock || 0);
      map[catId].value += Number(p.stock || 0) * Number(p.finalPrice || 0);
    }
    return Object.values(map).filter((c) => c.count > 0).sort((a, b) => b.count - a.count);
  };

  return {
    totalStock: stats._sum.stock || 0,
    totalValue: Number(totalValue),
    lowStockCount,
    repairCount,
    dispatchedOrders,
    categoryStock: Object.values(catMap),
    goldCategoryStock: aggregateByCategory(goldProducts),
    diamondCategoryStock: aggregateByCategory(diamondProducts)
  };
};

const getSalesReports = async (period, storeId = null, tenantId = null) => {
  const allowedTruncs = { daily: 'day', weekly: 'week', monthly: 'month', yearly: 'year' };
  const truncFormat = allowedTruncs[period] || 'month';
  const daysBack = period === 'daily' ? 30 : period === 'weekly' ? 90 : period === 'yearly' ? 3650 : 365;
  const startDate = new Date();
  startDate.setDate(startDate.getDate() - daysBack);

  const storeCondition = storeId ? Prisma.sql`AND "storeId" = ${storeId}` : Prisma.empty;
  const tenantCondition = tenantId ? Prisma.sql`AND "tenantId" = ${tenantId}` : Prisma.empty;

  const result = await prisma.$queryRaw`
    SELECT DATE_TRUNC(${truncFormat}, "createdAt") as "_id",
           SUM("grandTotal") as "totalSales",
           COUNT(id) as "orderCount"
    FROM "POSOrder"
    WHERE "status" = 'completed'
      AND "createdAt" >= ${startDate}
      ${tenantCondition}
      ${storeCondition}
    GROUP BY DATE_TRUNC(${truncFormat}, "createdAt")
    ORDER BY "_id" ASC
  `;

  return result.map((r) => ({
    _id: r._id,
    totalSales: Number(r.totalSales || 0),
    orderCount: Number(r.orderCount || 0)
  }));
};

const getStockList = async (options = {}) => {
  const { page = 1, limit = 20, search, category, status, tenantId, shopCode } = options;
  const skip = (Number(page) - 1) * Number(limit);

  const where = {
    ...(tenantId ? { tenantId } : {}),
    ...(shopCode ? { shopId: shopCode } : {}),
    deletedAt: null,
    sakkjewelworld: false
  };

  if (search) {
    where.OR = [
      { sku: { contains: search, mode: 'insensitive' } },
      { tagId: { contains: search, mode: 'insensitive' } },
      { huid: { contains: search, mode: 'insensitive' } },
      { name: { contains: search, mode: 'insensitive' } },
      { description: { contains: search, mode: 'insensitive' } }
    ];
  }
  if (category) where.category = { slug: category };
  if (status) {
    if (status === 'low_stock') where.stock = { lte: 5, gt: 0 };
    else if (status === 'out_of_stock') where.stock = 0;
    else if (status === 'in_stock') where.stock = { gt: 5 };
    else if (status === 'in_repair') where.internalState = 'IN_REPAIR';
  }

  const [products, total] = await Promise.all([
    prisma.product.findMany({
      where,
      select: {
        id: true, name: true, sku: true, tagId: true, huid: true, categoryId: true,
        category: { select: { id: true, name: true, slug: true } },
        metalDetails: true, stock: true, price: true, purchasePrice: true, finalPrice: true,
        status: true, internalState: true, images: true
      },
      orderBy: status === 'low_stock' ? { stock: 'asc' } : { updatedAt: 'desc' },
      skip,
      take: Number(limit)
    }),
    prisma.product.count({ where })
  ]);

  return { products, total, page: Number(page), limit: Number(limit) };
};

const exportProductsToCSV = async (tenantId) => {
  const products = await prisma.product.findMany({
    where: { tenantId, deletedAt: null },
    include: { metalDetails: true }
  });
  if (!products.length) return '';

  const flattened = products.map((p) => ({
    sku: p.sku,
    tagId: p.tagId,
    huid: p.huid || '',
    name: p.name,
    categoryId: p.categoryId,
    metalType: p.metalDetails?.metalType || '',
    purity: p.metalDetails?.purity || '',
    grossWeight: p.metalDetails?.grossWeight || 0,
    netWeight: p.metalDetails?.netWeight || 0,
    makingCharges: p.makingCharges,
    makingChargeType: p.makingChargeType,
    stoneCharges: p.stoneCharges,
    wastage: p.wastage,
    price: p.price,
    discount: p.discount,
    stock: p.stock,
    status: p.status,
    featured: p.featured,
    trending: p.trending,
    hsnCode: p.hsnCode,
    gstRate: p.gstRate
  }));

  const fields = Object.keys(flattened[0]);
  return new Parser({ fields }).parse(flattened);
};

const importProductsFromCSV = async (filePath, tenantId, shopCode = null) => {
  const results = [];
  const summary = { total: 0, created: 0, updated: 0, errors: [] };

  return new Promise((resolve, reject) => {
    fs.createReadStream(filePath)
      .pipe(csv())
      .on('data', (data) => results.push(data))
      .on('end', async () => {
        summary.total = results.length;

        for (const row of results) {
          try {
            const { sku, name, categoryId, metalType, price, stock } = row;
            if (!name || !categoryId || !metalType || !price) {
              summary.errors.push({ row, error: 'Missing required fields' });
              continue;
            }

            const baseData = {
              tenantId,
              shopId: row.shopId || shopCode || null,
              name,
              description: row.description || name,
              categoryId,
              price: Number(price),
              finalPrice: Number(row.finalPrice || price),
              stock: Number(stock || 0),
              discount: Number(row.discount || 0),
              makingCharges: Number(row.makingCharges || 0),
              makingChargeType: row.makingChargeType || 'per_gram',
              stoneCharges: Number(row.stoneCharges || 0),
              wastage: Number(row.wastage || 0),
              hsnCode: row.hsnCode || '7113',
              gstRate: Number(row.gstRate || 3),
              status: row.status || 'active',
              featured: row.featured === 'true' || row.isFeatured === 'true',
              trending: row.trending === 'true' || row.isTrending === 'true'
            };

            const metalCreate = {
              metalType,
              purity: row.purity || '22K',
              grossWeight: Number(row.grossWeight || row.weight || 0),
              netWeight: Number(row.netWeight || row.weight || 0)
            };

            if (sku && sku.trim() !== '') {
              const cleanSku = sku.trim();
              const existing = await prisma.product.findFirst({ where: { tenantId, sku: cleanSku } });
              if (existing) {
                await prisma.product.update({
                  where: { id: existing.id },
                  data: {
                    ...baseData,
                    metalDetails: { upsert: { create: metalCreate, update: metalCreate } }
                  }
                });
                summary.updated++;
                continue;
              }
              baseData.sku = cleanSku;
            } else {
              baseData.sku = `SKU-${Date.now()}-${crypto.randomInt(1000, 10000)}`;
            }

            baseData.tagId = row.tagId || `TAG-${baseData.sku}`;

            await prisma.product.create({
              data: {
                ...baseData,
                metalDetails: { create: metalCreate }
              }
            });
            summary.created++;
          } catch (error) {
            summary.errors.push({ row, error: error.message });
          }
        }
        resolve(summary);
      })
      .on('error', (error) => reject(error));
  });
};

const adjustStock = async (productId, quantityChange, userId, notes, tenantId = null, storeId = null) => {
  return await inventoryService.updateStock(productId, quantityChange, {
    type: 'adjustment',
    action: 'MANUAL_ADJUSTMENT',
    referenceId: userId,
    performedBy: userId,
    tenantId,
    storeId,
    notes: notes || 'Manual inventory adjustment'
  });
};

const deleteOrder = async (orderId, adminId, tenantId = null) => {
  const order = await prisma.order.findFirst({
    where: { id: orderId, ...(tenantId ? { tenantId } : {}) },
    include: { items: true }
  });

  const restoreCreditMemos = async (notes, resolvedTenantId) => {
    if (notes && notes.includes('PAYMENT_REF:credit_memo:')) {
      const notesArray = notes.split('||');
      for (const note of notesArray) {
        if (note.startsWith('PAYMENT_REF:credit_memo:')) {
          const parts = note.split(':');
          if (parts.length >= 4) {
            const memoId = parts[2];
            const amount = Number(parts[3]);
            if (memoId && !isNaN(amount)) {
              const memo = await prisma.creditMemo.findFirst({ where: { tenantId: resolvedTenantId, memoId } });
              if (memo) {
                await prisma.creditMemo.update({
                  where: { id: memo.id },
                  data: { balance: Number(memo.balance) + amount, status: 'active' }
                });
              }
            }
          }
        }
      }
    }
  };

  if (order) {
    await restoreCreditMemos(order.notes, order.tenantId);
    for (const item of order.items) {
      if (item.productId) {
        await inventoryService.updateStock(item.productId, item.quantity, {
          type: 'adjustment',
          action: 'ADMIN_DELETE_ORDER',
          performedBy: adminId,
          tenantId: order.tenantId,
          notes: 'Restored stock from deleted order'
        }).catch(() => {});
      }
    }
    await prisma.orderItem.deleteMany({ where: { orderId } });
    await prisma.order.delete({ where: { id: orderId } });
    return true;
  }

  const posOrder = await prisma.pOSOrder.findFirst({
    where: { id: orderId, ...(tenantId ? { tenantId } : {}) },
    include: { items: true }
  });
  if (posOrder) {
    await restoreCreditMemos(posOrder.notes, posOrder.tenantId);
    for (const item of posOrder.items) {
      if (item.productId) {
        await inventoryService.updateStock(item.productId, item.quantity, {
          type: 'adjustment',
          action: 'ADMIN_DELETE_POS_ORDER',
          performedBy: adminId,
          tenantId: posOrder.tenantId,
          storeId: posOrder.storeId,
          notes: 'Restored stock from deleted POS bill'
        }).catch(() => {});
      }
    }
    await prisma.pOSOrderItem.deleteMany({ where: { posOrderId: orderId } });
    await prisma.pOSOrder.delete({ where: { id: orderId } });
    return true;
  }
  throw ApiError.notFound('Order not found');
};

const updateOrderDetails = async (orderId, updateData, tenantId = null) => {
  const order = await prisma.order.findFirst({ where: { id: orderId, ...(tenantId ? { tenantId } : {}) } });
  if (order) {
    const data = {};
    if (updateData.paymentStatus) data.paymentStatus = updateData.paymentStatus;
    if (updateData.orderNumber) data.orderNumber = updateData.orderNumber;
    return await prisma.order.update({ where: { id: orderId }, data });
  }

  const posOrder = await prisma.pOSOrder.findFirst({ where: { id: orderId, ...(tenantId ? { tenantId } : {}) } });
  if (posOrder) {
    const data = {};
    if (updateData.orderNumber) data.orderNumber = updateData.orderNumber;
    const updatedPosOrder = await prisma.pOSOrder.update({ where: { id: orderId }, data });
    return { ...updatedPosOrder, source: 'pos' };
  }

  throw ApiError.notFound('Order not found');
};

module.exports = {
  getDashboardStats,
  adjustLoyaltyPoints,
  getAllOrders,
  updateOrderStatus,
  updateOrderDetails,
  deleteOrder,
  getAllUsers,
  getUserDetails,
  updateEmployee,
  createEmployee,
  deleteUser,
  toggleUserStatus,
  updateUserRole,
  getStockAnalytics,
  getSalesReports,
  getStockList,
  exportProductsToCSV,
  importProductsFromCSV,
  adjustStock
};
