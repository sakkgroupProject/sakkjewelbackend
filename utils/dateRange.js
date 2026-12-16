const ApiError = require('./ApiError');

/**
 * Parses and validates optional `startDate` / `endDate` query parameters.
 * Enforces valid ISO/YYYY-MM-DD format, startDate <= endDate, and inclusive
 * day bounds (00:00:00.000 to 23:59:59.999).
 *
 * @param {string|undefined} startDate
 * @param {string|undefined} endDate
 * @returns {{ gte?: Date, lte?: Date } | null}
 */
const parseDateRangeFilter = (startDate, endDate) => {
  const hasStart = typeof startDate === 'string' && startDate.trim() !== '';
  const hasEnd = typeof endDate === 'string' && endDate.trim() !== '';
  if (!hasStart && !hasEnd) return null;

  let start = null;
  let end = null;

  if (hasStart) {
    start = new Date(startDate.trim());
    if (isNaN(start.getTime())) {
      throw ApiError.badRequest('Invalid From (startDate) format');
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(startDate.trim())) {
      start.setUTCHours(0, 0, 0, 0);
    }
  }

  if (hasEnd) {
    end = new Date(endDate.trim());
    if (isNaN(end.getTime())) {
      throw ApiError.badRequest('Invalid To (endDate) format');
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(endDate.trim())) {
      end.setUTCHours(23, 59, 59, 999);
    }
  }

  if (start && end && start > end) {
    throw ApiError.badRequest('From date cannot be later than To date');
  }

  const filter = {};
  if (start) filter.gte = start;
  if (end) filter.lte = end;
  return filter;
};

module.exports = { parseDateRangeFilter };
