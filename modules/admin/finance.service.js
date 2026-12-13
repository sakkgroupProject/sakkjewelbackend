const prisma = require('../../config/prisma');

const calculateGrossProfit = async (startDate, endDate, tenantId, storeId = null) => {
  const start = new Date(startDate);
  const end = new Date(endDate);
  end.setHours(23, 59, 59, 999);

  const onlineOrders = await prisma.order.findMany({
    where: {
      ...(tenantId ? { tenantId } : {}),
      ...(storeId ? { storeId } : {}),
      createdAt: { gte: start, lte: end },
      paymentStatus: { in: ['completed', 'COMPLETED'] }
    },
    include: { items: { include: { product: true } } }
  });

  let onlineRevenue = 0;
  let onlineCOGS = 0;

  onlineOrders.forEach((order) => {
    order.items.forEach((item) => {
      onlineRevenue += Number(item.unitPrice) * item.quantity;
      onlineCOGS += item.product?.purchasePrice ? Number(item.product.purchasePrice) * item.quantity : 0;
    });
  });

  const posOrders = await prisma.pOSOrder.findMany({
    where: {
      ...(tenantId ? { tenantId } : {}),
      ...(storeId ? { storeId } : {}),
      createdAt: { gte: start, lte: end },
      status: { in: ['completed', 'COMPLETED'] }
    },
    include: { items: { include: { product: true } } }
  });

  let posRevenue = 0;
  let posCOGS = 0;

  posOrders.forEach((order) => {
    order.items.forEach((item) => {
      posRevenue += Number(item.totalPrice);
      posCOGS += item.product?.purchasePrice ? Number(item.product.purchasePrice) * item.quantity : 0;
    });
  });

  return {
    online: {
      revenue: onlineRevenue,
      cost: onlineCOGS,
      profit: onlineRevenue - onlineCOGS
    },
    pos: {
      revenue: posRevenue,
      cost: posCOGS,
      profit: posRevenue - posCOGS
    },
    unified: {
      totalRevenue: onlineRevenue + posRevenue,
      totalCost: onlineCOGS + posCOGS,
      totalProfit: onlineRevenue - onlineCOGS + (posRevenue - posCOGS)
    }
  };
};

const calculateInventoryValue = async (tenantId, shopCode = null) => {
  const products = await prisma.product.findMany({
    where: {
      ...(tenantId ? { tenantId } : {}),
      ...(shopCode ? { shopId: shopCode } : {}),
      deletedAt: null
    },
    select: { stock: true, purchasePrice: true }
  });

  let totalItems = 0;
  let totalValue = 0;

  products.forEach((p) => {
    totalItems += p.stock;
    totalValue += p.stock * (p.purchasePrice ? Number(p.purchasePrice) : 0);
  });

  return {
    totalItems,
    totalValue
  };
};

module.exports = {
  calculateGrossProfit,
  calculateInventoryValue
};
