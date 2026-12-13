const productService = require('./product.service');
const inventoryService = require('./inventory.service');
const ApiResponse = require('../../utils/ApiResponse');
const { asyncHandler } = require('../../middlewares/error.middleware');

const getAllProducts = asyncHandler(async (req, res) => {
  const filters = { tenantId: req.tenantId };
  const options = { ...req.query, tenantId: req.tenantId, branchId: req.branchId, shopCode: req.shopCode };

  const result = await productService.getAllProducts(filters, options);
  ApiResponse.paginated(result.products, result.page, result.limit, result.total).send(res);
});

const getProduct = asyncHandler(async (req, res) => {
  const product = await productService.getProductById(req.params.id, req.tenantId);
  ApiResponse.success(product, 'Product fetched successfully').send(res);
});

const scanProduct = asyncHandler(async (req, res) => {
  const product = await productService.getProductByScannedCode(req.params.code, req.tenantId, req.branchId);
  ApiResponse.success(product, 'Product found successfully').send(res);
});

const createProduct = asyncHandler(async (req, res) => {
  const imagePaths = req.files ? req.files.map((f) => f.path) : [];
  const product = await productService.createProduct(
    req.body,
    imagePaths,
    req.user?.id,
    req.tenantId,
    req.branchId || null,
    req.shopCode || null
  );
  ApiResponse.created(product, 'Product created successfully').send(res);
});

const updateProduct = asyncHandler(async (req, res) => {
  const imagePaths = req.files ? req.files.map((f) => f.path) : [];
  let imagesToDelete = [];
  if (req.body.imagesToDelete) {
    try {
      imagesToDelete = JSON.parse(req.body.imagesToDelete);
    } catch {
      imagesToDelete = Array.isArray(req.body.imagesToDelete) ? req.body.imagesToDelete : [req.body.imagesToDelete];
    }
  }

  const product = await productService.updateProduct(
    req.params.id,
    req.body,
    imagePaths,
    imagesToDelete,
    req.user?.id,
    req.tenantId
  );
  ApiResponse.success(product, 'Product updated successfully').send(res);
});

const updateStock = asyncHandler(async (req, res) => {
  const { stock, quantityChange, notes } = req.body;
  const product = await productService.updateProductStock(
    req.params.id,
    { stock, quantityChange, notes },
    req.user?.id,
    req.tenantId,
    req.branchId || null
  );
  ApiResponse.success(product, 'Stock updated successfully').send(res);
});

const deleteProduct = asyncHandler(async (req, res) => {
  await productService.deleteProduct(req.params.id, req.user?.id, req.tenantId);
  ApiResponse.success(null, 'Product deleted successfully').send(res);
});

const getProductsByCategory = asyncHandler(async (req, res) => {
  const { category } = req.params;
  const options = { ...req.query, tenantId: req.tenantId };
  const result = await productService.getProductsByCategory(category, options);

  ApiResponse.paginated(
    result.products,
    result.page,
    result.limit,
    result.total,
    `Products fetched for category: ${category}`
  ).send(res);
});

const getFeaturedProducts = asyncHandler(async (req, res) => {
  const options = { ...req.query, tenantId: req.tenantId };
  const result = await productService.getFeaturedProducts(options);
  ApiResponse.paginated(result.products, result.page, result.limit, result.total, 'Featured products fetched successfully').send(res);
});

const getTrendingProducts = asyncHandler(async (req, res) => {
  const options = { ...req.query, tenantId: req.tenantId };
  const result = await productService.getTrendingProducts(options);
  ApiResponse.paginated(result.products, result.page, result.limit, result.total, 'Trending products fetched successfully').send(res);
});

const reserveProduct = asyncHandler(async (req, res) => {
  const result = await inventoryService.reserveProduct(
    req.params.id,
    req.body || {},
    req.user?.id,
    req.tenantId,
    req.branchId || req.body?.storeId || null
  );
  ApiResponse.success(result, 'Product reserved for customer').send(res);
});

const releaseReservation = asyncHandler(async (req, res) => {
  const result = await inventoryService.releaseProductReservation(
    req.params.id,
    req.body || {},
    req.user?.id,
    req.tenantId,
    req.branchId || req.body?.storeId || null
  );
  ApiResponse.success(result, 'Product reservation released').send(res);
});

const printTag = asyncHandler(async (req, res) => {
  const log = await inventoryService.printProductTag(
    req.params.id,
    req.body || {},
    req.user?.id,
    req.tenantId
  );
  ApiResponse.created(log, 'Tag print recorded').send(res);
});

const getTagHistory = asyncHandler(async (req, res) => {
  const logs = await inventoryService.getTagPrintHistory(req.params.id, req.tenantId);
  ApiResponse.success(logs, 'Tag print history fetched').send(res);
});

module.exports = {
  getAllProducts,
  getProduct,
  scanProduct,
  createProduct,
  updateProduct,
  updateStock,
  deleteProduct,
  getProductsByCategory,
  getFeaturedProducts,
  getTrendingProducts,
  reserveProduct,
  releaseReservation,
  printTag,
  getTagHistory
};
