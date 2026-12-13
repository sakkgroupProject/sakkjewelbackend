const vendorService = require('./vendor.service');
const ApiResponse = require('../../utils/ApiResponse');
const { asyncHandler } = require('../../middlewares/error.middleware');

const createVendor = asyncHandler(async (req, res) => {
  const vendor = await vendorService.createVendor(req.body, req.user?.role, req.tenantId);
  ApiResponse.created(vendor, 'Vendor created successfully').send(res);
});

const getAllVendors = asyncHandler(async (req, res) => {
  const vendors = await vendorService.getAllVendors(req.query, req.tenantId);
  if (vendors && vendors.items) {
    return ApiResponse.paginated(vendors.items, vendors.page, req.query.limit || 10, vendors.total, 'Vendors fetched successfully').send(res);
  }
  ApiResponse.success(vendors, 'Vendors fetched successfully').send(res);
});

const getVendorById = asyncHandler(async (req, res) => {
  const vendor = await vendorService.getVendorById(req.params.id, req.tenantId);
  ApiResponse.success(vendor, 'Vendor details fetched').send(res);
});

const updateVendor = asyncHandler(async (req, res) => {
  const vendor = await vendorService.updateVendor(req.params.id, req.body, req.user?.role, req.tenantId);
  ApiResponse.success(vendor, 'Vendor updated successfully').send(res);
});

const deleteVendor = asyncHandler(async (req, res) => {
  await vendorService.deleteVendor(req.params.id, req.tenantId);
  ApiResponse.success(null, 'Vendor deleted successfully').send(res);
});

module.exports = {
  createVendor,
  getAllVendors,
  getVendorById,
  updateVendor,
  deleteVendor
};
