const contactService = require('./contact.service');
const ApiResponse = require('../../utils/ApiResponse');
const { asyncHandler } = require('../../middlewares/error.middleware');

const submitInquiry = asyncHandler(async (req, res) => {
  const inquiry = await contactService.submitInquiry(req.body, req.tenantId);
  ApiResponse.success(inquiry, 'Inquiry submitted successfully', 201).send(res);
});

const getAllInquiries = asyncHandler(async (req, res) => {
  const inquiries = await contactService.getAllInquiries(req.query, req.tenantId);
  if (inquiries && inquiries.items) {
    return ApiResponse.paginated(
      inquiries.items,
      inquiries.page,
      req.query.limit || 10,
      inquiries.total,
      'Inquiries fetched successfully'
    ).send(res);
  }
  ApiResponse.success(inquiries, 'Inquiries fetched successfully').send(res);
});

const deleteInquiry = asyncHandler(async (req, res) => {
  const { id } = req.params;
  await contactService.deleteInquiry(id, req.tenantId);
  ApiResponse.success(null, 'Inquiry deleted successfully').send(res);
});

module.exports = {
  submitInquiry,
  getAllInquiries,
  deleteInquiry
};
