const defaultPrisma = require('../config/prisma');

/**
 * Compute Indian Financial Year string e.g. "26-27" (Apr-Mar)
 */
function getFinancialYearCode(date = new Date()) {
  const year = date.getFullYear();
  const month = date.getMonth(); // 0-indexed (3 = April)
  const startYear = month >= 3 ? year : year - 1;
  const endYear = startYear + 1;
  return `${String(startYear).slice(-2)}-${String(endYear).slice(-2)}`;
}

/**
 * Transaction-safe per-tenant, per-branch, per-FY sequential document number generator.
 * Ensures Tenant A / Branch A1 invoice sequence never collides with Tenant B or Branch A2.
 */
async function nextBranchDocumentNumber({
  tx = defaultPrisma,
  tenantId,
  storeId,
  docType = 'INVOICE',
  prefix = 'INV',
  padLength = 6
}) {
  if (!tenantId || !storeId) {
    throw new Error('tenantId and storeId are required to generate branch document numbers');
  }
  const fy = getFinancialYearCode();

  const seq = await tx.invoiceSequence.upsert({
    where: {
      tenantId_storeId_docType_financialYear: {
        tenantId,
        storeId,
        docType,
        financialYear: fy
      }
    },
    update: {
      lastNumber: { increment: 1 }
    },
    create: {
      tenantId,
      storeId,
      docType,
      financialYear: fy,
      lastNumber: 1
    }
  });

  const cleanPrefix = String(prefix || 'INV').replace(/-+$/, '').toUpperCase();
  return `${cleanPrefix}-${fy}-${String(seq.lastNumber).padStart(padLength, '0')}`;
}

/**
 * Load BranchInvoiceSettings and build an immutable JSON snapshot of the shop & branch
 * identity at the exact time a bill/invoice/memo/repair/scheme/PO is created.
 */
async function buildBusinessSnapshot({ tx = defaultPrisma, tenantId, storeId }) {
  if (!tenantId) return null;

  const [tenant, store] = await Promise.all([
    tx.tenant.findUnique({ where: { id: tenantId } }),
    storeId
      ? tx.store.findFirst({
          where: { id: storeId, tenantId },
          include: { invoiceSettings: true }
        })
      : tx.store.findFirst({
          where: { tenantId, isPrimary: true },
          include: { invoiceSettings: true }
        })
  ]);

  if (!tenant) return null;
  const cfg = store?.invoiceSettings || {};

  return {
    snapshotVersion: 1,
    capturedAt: new Date().toISOString(),
    tenantId: tenant.id,
    tenantCode: tenant.code,
    storeId: store?.id || null,
    branchCode: store?.shop_id || null,
    branchName: store?.name || null,
    businessName: cfg.businessName || tenant.legalName || tenant.businessName,
    displayName: cfg.displayName || (store ? `${tenant.businessName} — ${store.name}` : tenant.businessName),
    logoUrl: cfg.logoUrl || tenant.logoUrl || null,
    address: cfg.address || store?.address || tenant.address || '',
    city: cfg.city || store?.city || tenant.city || '',
    state: cfg.state || store?.state || tenant.state || '',
    pincode: cfg.pincode || store?.pincode || tenant.pincode || '',
    phone: cfg.phone || store?.phone || tenant.ownerPhone || '',
    email: cfg.email || store?.email || tenant.ownerEmail || '',
    gstin: cfg.gstin || store?.gstin || tenant.gstin || '',
    pan: cfg.pan || store?.pan || tenant.pan || '',
    cin: cfg.cin || store?.cin || tenant.cin || '',
    stateCode: cfg.stateCode || store?.stateCode || '',
    placeOfSupply: cfg.placeOfSupply || store?.placeOfSupply || (store ? `${store.city}, ${store.state}` : ''),
    invoicePrefix: cfg.invoicePrefix || store?.shop_id || 'INV',
    invoiceFooter: cfg.invoiceFooter || `Thank you for shopping with ${tenant.businessName}. Powered by SAKK JEWEL ERP.`,
    termsConditions: cfg.termsConditions || '1. Goods once sold cannot be returned without original invoice.',
    bankDetails: cfg.bankDetails || null,
    upiId: cfg.upiId || null,
    signatureUrl: cfg.signatureUrl || null,
    taxConfiguration: cfg.taxConfiguration || { defaultGstRate: 3, cgstRate: 1.5, sgstRate: 1.5 },
    invoiceTemplateId: cfg.invoiceTemplateId || 'a4',
    poweredBy: 'SAKK JEWEL ERP'
  };
}

async function resolveBranchIdForTenant({ tx, tenantId, storeId = null }) {
  if (storeId) return storeId;
  if (!tenantId) return null;
  const db = tx || require('../config/prisma');
  const primaryBranch = await db.store.findFirst({
    where: { tenantId },
    orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
    select: { id: true }
  });
  return primaryBranch?.id || null;
}

module.exports = {
  getFinancialYearCode,
  nextBranchDocumentNumber,
  buildBusinessSnapshot,
  resolveBranchIdForTenant
};
