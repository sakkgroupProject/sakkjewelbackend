const bannerService = require('./banner.service');
const ApiResponse = require('../../utils/ApiResponse');
const ApiError = require('../../utils/ApiError');
const { asyncHandler } = require('../../middlewares/error.middleware');
const { deleteFile } = require('../../middlewares/upload.middleware');

const getAllBanners = asyncHandler(async (req, res) => {
  const result = await bannerService.getAllBanners(req.query, req.tenantId);
  if (req.query.page && req.query.limit) {
    return ApiResponse.paginated(result.items, result.page, result.limit, result.total, 'Banners fetched successfully').send(res);
  }
  ApiResponse.success(result, 'Banners fetched successfully').send(res);
});

const getActiveBanners = asyncHandler(async (req, res) => {
  const { type } = req.query;
  const banners = await bannerService.getActiveBanners(type, req.tenantId);
  ApiResponse.success(banners, 'Active banners fetched').send(res);
});

const createBanner = asyncHandler(async (req, res) => {
  if (!req.file) throw ApiError.badRequest('Banner image required');

  const banner = await bannerService.createBanner(req.body, req.file.path, req.tenantId);
  await deleteFile(req.file.path);

  ApiResponse.created(banner, 'Banner created successfully').send(res);
});

const updateBanner = asyncHandler(async (req, res) => {
  const imagePath = req.file ? req.file.path : null;
  const banner = await bannerService.updateBanner(req.params.id, req.body, imagePath, req.tenantId);

  if (imagePath) await deleteFile(imagePath);

  ApiResponse.success(banner, 'Banner updated successfully').send(res);
});

const deleteBanner = asyncHandler(async (req, res) => {
  await bannerService.deleteBanner(req.params.id, req.tenantId);
  ApiResponse.success(null, 'Banner deleted successfully').send(res);
});

module.exports = {
  getAllBanners,
  getActiveBanners,
  createBanner,
  updateBanner,
  deleteBanner
};
