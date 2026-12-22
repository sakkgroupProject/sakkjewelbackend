const prisma = require('../../config/prisma');
const ApiError = require('../../utils/ApiError');
const { nextBranchDocumentNumber } = require('../../utils/businessSnapshot');
const crypto = require('crypto');

/**
 * List branches accessible to the authenticated tenant user.
 */
const listAuthorizedBranches = async (tenantId, membership) => {
  const where = { tenantId };
  if (membership && !membership.canAccessAllBranches) {
    const allowedIds = Array.from(
      new Set([
        ...(membership.authorizedBranchIds || []),
        ...(membership.primaryBranchId ? [membership.primaryBranchId] : [])
      ])
    );
    where.id = { in: allowedIds };
  }

  return await prisma.store.findMany({
    where,
    include: {
      manager: { select: { id: true, name: true, phone: true, email: true } },
      invoiceSettings: true
    },
    orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }]
  });
};

/**
 * Create a new branch under tenantId and initialize its BranchInvoiceSettings.
 */
const createBranch = async (tenantId, data, performedById) => {
  const {
    name,
    shop_id,
    address,
    city,
    state,
    stateCode,
    placeOfSupply,
    pincode,
    phone,
    email,
    gstin,
    pan,
    cin,
    managerId,
    invoicePrefix,
    invoiceTemplateId = 'a4',
    invoiceSettings = {}
  } = data;

  if (!name || !address || !city || !state || !pincode || !phone) {
    throw ApiError.badRequest('Branch name, address, city, state, pincode, and phone are required');
  }

  const tenant = await prisma.tenant.findUnique({
    where: { id: tenantId },
    include: { subscription: { include: { plan: true } } }
  });
  if (!tenant) throw ApiError.notFound('Tenant not found');

  const subscription = tenant.subscription;
  if (subscription?.plan && subscription.plan.maxBranches !== -1) {
    const allowedBranches = (subscription.plan.maxBranches || 1) + (subscription.extraBranches || 0);
    const activeBranches = await prisma.store.count({
      where: { tenantId, status: { not: 'closed' } }
    });
    if (activeBranches >= allowedBranches) {
      throw ApiError.forbidden(
        `Branch limit reached (${activeBranches}/${allowedBranches}) for your current "${subscription.plan.name}" plan. Please upgrade or add an extra branch add-on.`
      );
    }
  }

  const branchCode = (
    shop_id ||
    `${tenant.code.replace(/[^A-Z0-9]/gi, '')}-${city.slice(0, 3).toUpperCase()}-${crypto.randomInt(100, 1000)}`
  ).toUpperCase();

  const existingCode = await prisma.store.findFirst({
    where: { tenantId, shop_id: branchCode }
  });
  if (existingCode) {
    throw ApiError.conflict(`Branch code "${branchCode}" already exists in your business`);
  }

  return await prisma.$transaction(async (tx) => {
    const resolvedGstin = gstin || tenant.gstin || null;
    const resolvedStateCode =
      stateCode ||
      (resolvedGstin && resolvedGstin.length >= 2 ? resolvedGstin.slice(0, 2) : null);

    const store = await tx.store.create({
      data: {
        tenantId,
        name,
        shop_id: branchCode,
        isPrimary: false,
        address,
        city,
        state,
        stateCode: resolvedStateCode,
        placeOfSupply: placeOfSupply || `${city}, ${state}`,
        pincode,
        phone,
        email: email || tenant.ownerEmail || null,
        gstin: resolvedGstin,
        pan: pan || tenant.pan || null,
        cin: cin || tenant.cin || null,
        managerId: managerId || null,
        status: 'active',
        isActive: true
      }
    });

    const settings = await tx.branchInvoiceSettings.create({
      data: {
        tenantId,
        storeId: store.id,
        businessName: invoiceSettings.businessName || tenant.legalName || tenant.businessName,
        displayName: invoiceSettings.displayName || `${tenant.businessName} — ${name}`,
        logoUrl: invoiceSettings.logoUrl || tenant.logoUrl || null,
        address,
        city,
        state,
        pincode,
        phone,
        email: email || tenant.ownerEmail || null,
        gstin: resolvedGstin,
        pan: pan || tenant.pan || null,
        cin: cin || tenant.cin || null,
        stateCode: resolvedStateCode,
        placeOfSupply: placeOfSupply || `${city}, ${state}`,
        invoicePrefix: (invoicePrefix || invoiceSettings.invoicePrefix || branchCode.slice(0, 8)).toUpperCase(),
        invoiceFooter: invoiceSettings.invoiceFooter || `Thank you for shopping with ${tenant.businessName}. Powered by SAKK JEWEL ERP.`,
        termsConditions: invoiceSettings.termsConditions || '1. Goods once sold cannot be returned without original invoice.\n2. Subject to local jurisdiction.',
        bankDetails: invoiceSettings.bankDetails || null,
        upiId: invoiceSettings.upiId || null,
        signatureUrl: invoiceSettings.signatureUrl || null,
        taxConfiguration: invoiceSettings.taxConfiguration || { defaultGstRate: 3, cgstRate: 1.5, sgstRate: 1.5 },
        invoiceTemplateId: invoiceSettings.invoiceTemplateId || invoiceTemplateId
      }
    });

    if (performedById) {
      await tx.audit.create({
        data: {
          tenantId,
          storeId: store.id,
          entityType: 'Store',
          entityId: store.id,
          action: 'CREATE',
          changes: { name, shop_id: branchCode },
          performedById
        }
      });
    }

    return { ...store, invoiceSettings: settings };
  });
};

const getBranchById = async (tenantId, branchId) => {
  const branch = await prisma.store.findFirst({
    where: {
      tenantId,
      OR: [{ id: branchId }, { shop_id: branchId }]
    },
    include: {
      manager: { select: { id: true, name: true, phone: true, email: true } },
      invoiceSettings: true
    }
  });
  if (!branch) throw ApiError.notFound('Branch not found');
  return branch;
};

const updateBranch = async (tenantId, branchId, data) => {
  const branch = await getBranchById(tenantId, branchId);
  const allowed = ['name', 'address', 'city', 'state', 'stateCode', 'placeOfSupply', 'pincode', 'phone', 'email', 'gstin', 'pan', 'cin', 'managerId', 'status', 'isActive', 'metadata'];
  const updateData = {};
  for (const k of allowed) {
    if (data[k] !== undefined) updateData[k] = data[k];
  }

  return await prisma.store.update({
    where: { id: branch.id },
    data: updateData,
    include: { invoiceSettings: true, manager: { select: { id: true, name: true, phone: true } } }
  });
};

const getBranchInvoiceSettings = async (tenantId, branchId) => {
  const branch = await getBranchById(tenantId, branchId);
  if (branch.invoiceSettings) return branch.invoiceSettings;

  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  return await prisma.branchInvoiceSettings.create({
    data: {
      tenantId,
      storeId: branch.id,
      businessName: tenant?.legalName || tenant?.businessName || branch.name,
      displayName: `${tenant?.businessName || branch.name} — ${branch.name}`,
      address: branch.address,
      city: branch.city,
      state: branch.state,
      pincode: branch.pincode,
      phone: branch.phone,
      email: branch.email,
      gstin: branch.gstin,
      pan: branch.pan,
      cin: branch.cin,
      stateCode: branch.stateCode,
      placeOfSupply: branch.placeOfSupply || `${branch.city}, ${branch.state}`,
      invoicePrefix: branch.shop_id.slice(0, 8).toUpperCase()
    }
  });
};

const updateBranchInvoiceSettings = async (tenantId, branchId, payload) => {
  const branch = await getBranchById(tenantId, branchId);
  const existing = await getBranchInvoiceSettings(tenantId, branch.id);

  const fields = [
    'businessName', 'displayName', 'logoUrl', 'address', 'city', 'state', 'pincode',
    'phone', 'email', 'gstin', 'pan', 'cin', 'stateCode', 'placeOfSupply',
    'invoicePrefix', 'invoiceFooter', 'termsConditions', 'bankDetails',
    'upiId', 'signatureUrl', 'taxConfiguration', 'invoiceTemplateId'
  ];

  const data = {};
  for (const f of fields) {
    if (payload[f] !== undefined) data[f] = payload[f];
  }
  if (data.invoicePrefix) {
    data.invoicePrefix = String(data.invoicePrefix).toUpperCase().trim();
  }

  return await prisma.branchInvoiceSettings.update({
    where: { id: existing.id },
    data
  });
};

const closeBranch = async (tenantId, branchId, performedById) => {
  const branch = await getBranchById(tenantId, branchId);
  if (branch.isPrimary) {
    throw ApiError.badRequest('Primary branch cannot be closed');
  }

  return await prisma.$transaction(async (tx) => {
    const updated = await tx.store.update({
      where: { id: branch.id },
      data: { status: 'closed', isActive: false, closedAt: new Date() }
    });

    await tx.audit.create({
      data: {
        tenantId,
        storeId: branch.id,
        entityType: 'Store',
        entityId: branch.id,
        action: 'CLOSE_BRANCH',
        changes: { previousStatus: branch.status, newStatus: 'closed' },
        performedById
      }
    });

    return updated;
  });
};

// ---------------------------------------------------------
// INTER-BRANCH STOCK TRANSFERS (TENANT-ISOLATED)
// ---------------------------------------------------------

const listStockTransfers = async (tenantId, query = {}) => {
  const where = { tenantId };
  if (query.status) where.status = query.status;
  if (query.storeId) {
    where.OR = [{ fromStoreId: query.storeId }, { toStoreId: query.storeId }];
  }

  return await prisma.stockTransfer.findMany({
    where,
    include: {
      fromStore: { select: { id: true, name: true, shop_id: true } },
      toStore: { select: { id: true, name: true, shop_id: true } },
      items: {
        include: {
          product: { select: { id: true, name: true, sku: true, tagId: true, huid: true, metalDetails: true } }
        }
      }
    },
    orderBy: { createdAt: 'desc' }
  });
};

const createStockTransfer = async (tenantId, data, requestedById) => {
  const { fromStoreId, toStoreId, items, notes } = data;
  if (!fromStoreId || !toStoreId || !Array.isArray(items) || items.length === 0) {
    throw ApiError.badRequest('Source branch, destination branch, and at least one item are required');
  }
  if (fromStoreId === toStoreId) {
    throw ApiError.badRequest('Source and destination branches must be different');
  }

  const [fromStore, toStore] = await Promise.all([
    prisma.store.findFirst({ where: { id: fromStoreId, tenantId, isActive: true } }),
    prisma.store.findFirst({ where: { id: toStoreId, tenantId, isActive: true } })
  ]);

  if (!fromStore || !toStore) {
    throw ApiError.forbidden('Both branches must belong to your shop and be active');
  }

  return await prisma.$transaction(async (tx) => {
    const transferNumber = await nextBranchDocumentNumber({
      tx,
      tenantId,
      storeId: fromStore.id,
      docType: 'STOCK_TRANSFER',
      prefix: 'TRF'
    });

    for (const item of items) {
      const prod = await tx.product.findFirst({
        where: { id: item.productId, tenantId, deletedAt: null }
      });
      if (!prod) {
        throw ApiError.notFound(`Product ${item.productId} not found in your shop`);
      }
    }

    return await tx.stockTransfer.create({
      data: {
        tenantId,
        transferNumber,
        fromStoreId: fromStore.id,
        toStoreId: toStore.id,
        status: 'requested',
        requestedById,
        notes: notes || null,
        items: {
          create: items.map((i) => ({
            productId: i.productId,
            quantity: Number(i.quantity) || 1,
            grossWeight: i.grossWeight ? Number(i.grossWeight) : null,
            netWeight: i.netWeight ? Number(i.netWeight) : null,
            notes: i.notes || null
          }))
        }
      },
      include: {
        fromStore: { select: { id: true, name: true, shop_id: true } },
        toStore: { select: { id: true, name: true, shop_id: true } },
        items: { include: { product: { select: { id: true, name: true, sku: true } } } }
      }
    });
  });
};

const dispatchStockTransfer = async (tenantId, transferId, dispatchedById) => {
  return await prisma.$transaction(async (tx) => {
    const transfer = await tx.stockTransfer.findFirst({
      where: { id: transferId, tenantId },
      include: { items: true }
    });
    if (!transfer) throw ApiError.notFound('Stock transfer not found');
    if (!['requested', 'approved'].includes(transfer.status)) {
      throw ApiError.badRequest(`Cannot dispatch transfer in status "${transfer.status}"`);
    }

    for (const item of transfer.items) {
      const product = await tx.product.findFirst({
        where: { id: item.productId, tenantId }
      });
      if (!product) throw ApiError.notFound(`Product ${item.productId} not found`);

      const bal = await tx.inventoryBalance.findUnique({
        where: { productId_storeId: { productId: item.productId, storeId: transfer.fromStoreId } }
      });

      const available = bal ? bal.quantity : product.stock;
      if (available < item.quantity) {
        throw ApiError.badRequest(`Insufficient stock for ${product.name} at source branch`);
      }

      if (bal) {
        await tx.inventoryBalance.update({
          where: { id: bal.id },
          data: { quantity: { decrement: item.quantity } }
        });
      }

      await tx.inventoryBalance.upsert({
        where: { productId_storeId: { productId: item.productId, storeId: transfer.toStoreId } },
        update: { inTransitQuantity: { increment: item.quantity } },
        create: {
          tenantId,
          productId: item.productId,
          storeId: transfer.toStoreId,
          quantity: 0,
          inTransitQuantity: item.quantity
        }
      });

      await tx.product.update({
        where: { id: item.productId },
        data: { internalState: 'IN_TRANSIT' }
      });

      await tx.stockMovement.create({
        data: {
          tenantId,
          storeId: transfer.fromStoreId,
          productId: item.productId,
          transactionId: `MOV-${crypto.randomUUID()}`,
          movementType: 'transfer_out',
          quantityDelta: -item.quantity,
          weightDelta: item.netWeight ? -Number(item.netWeight) : null,
          beforeQty: available,
          afterQty: available - item.quantity,
          referenceType: 'StockTransfer',
          referenceId: transfer.id,
          performedById: dispatchedById,
          notes: `Dispatched transfer ${transfer.transferNumber}`
        }
      });
    }

    return await tx.stockTransfer.update({
      where: { id: transfer.id },
      data: {
        status: 'in_transit',
        dispatchedById,
        dispatchedAt: new Date()
      },
      include: {
        fromStore: { select: { id: true, name: true, shop_id: true } },
        toStore: { select: { id: true, name: true, shop_id: true } },
        items: { include: { product: { select: { id: true, name: true, sku: true } } } }
      }
    });
  });
};

const receiveStockTransfer = async (tenantId, transferId, receivedById, actor = {}) => {
  return await prisma.$transaction(async (tx) => {
    const transfer = await tx.stockTransfer.findFirst({
      where: { id: transferId, tenantId },
      include: { items: true, toStore: true }
    });
    if (!transfer) throw ApiError.notFound('Stock transfer not found');
    if (!['dispatched', 'in_transit'].includes(transfer.status)) {
      throw ApiError.badRequest(`Cannot receive transfer in status "${transfer.status}"`);
    }

    const isSuperAdmin = ['super_admin', 'platform_admin'].includes(String(actor.actorRole || '').toLowerCase());
    if (!isSuperAdmin) {
      if (actor.actorBranchId && actor.actorBranchId !== transfer.toStoreId) {
        throw ApiError.forbidden('Only the receiving branch can confirm receipt of this stock transfer');
      }
      if (!actor.actorBranchId && transfer.fromStoreId === transfer.toStoreId) {
        throw ApiError.forbidden('Receiving branch authorization is required');
      }
    }

    for (const item of transfer.items) {
      const destBal = await tx.inventoryBalance.findUnique({
        where: { productId_storeId: { productId: item.productId, storeId: transfer.toStoreId } }
      });
      const beforeQty = destBal ? destBal.quantity : 0;

      await tx.inventoryBalance.upsert({
        where: { productId_storeId: { productId: item.productId, storeId: transfer.toStoreId } },
        update: {
          quantity: { increment: item.quantity },
          inTransitQuantity: { decrement: Math.min(destBal?.inTransitQuantity || 0, item.quantity) }
        },
        create: {
          tenantId,
          productId: item.productId,
          storeId: transfer.toStoreId,
          quantity: item.quantity,
          inTransitQuantity: 0
        }
      });

      await tx.product.update({
        where: { id: item.productId },
        data: {
          internalState: 'AVAILABLE',
          shopId: transfer.toStore.shop_id
        }
      });

      await tx.stockMovement.create({
        data: {
          tenantId,
          storeId: transfer.toStoreId,
          productId: item.productId,
          transactionId: `MOV-${crypto.randomUUID()}`,
          movementType: 'transfer_in',
          quantityDelta: item.quantity,
          weightDelta: item.netWeight ? Number(item.netWeight) : null,
          beforeQty,
          afterQty: beforeQty + item.quantity,
          referenceType: 'StockTransfer',
          referenceId: transfer.id,
          performedById: receivedById,
          notes: `Received transfer ${transfer.transferNumber}`
        }
      });
    }

    return await tx.stockTransfer.update({
      where: { id: transfer.id },
      data: {
        status: 'received',
        receivedById,
        receivedAt: new Date()
      },
      include: {
        fromStore: { select: { id: true, name: true, shop_id: true } },
        toStore: { select: { id: true, name: true, shop_id: true } },
        items: { include: { product: { select: { id: true, name: true, sku: true } } } }
      }
    });
  });
};

module.exports = {
  listAuthorizedBranches,
  createBranch,
  getBranchById,
  updateBranch,
  getBranchInvoiceSettings,
  updateBranchInvoiceSettings,
  closeBranch,
  listStockTransfers,
  createStockTransfer,
  dispatchStockTransfer,
  receiveStockTransfer
};
