import { ZodError } from 'zod';
import multer from 'multer';
import { config } from '../config.js';

export class HttpError extends Error {
  /**
   * @param {number} status HTTP status code
   * @param {string} message Safe, user-facing message
   * @param {{code?: string, fields?: Record<string,string>}} [extra]
   */
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = extra.code;
    this.fields = extra.fields;
  }
}

export const badRequest = (msg, fields) => new HttpError(400, msg, { fields });
export const unauthorized = (msg = 'Authentication required', code) => new HttpError(401, msg, { code });
export const forbidden = (msg = 'You do not have permission to do this') => new HttpError(403, msg);
export const notFound = (msg = 'Not found') => new HttpError(404, msg);
export const conflict = (msg, fields) => new HttpError(409, msg, { fields });

/** Parses data with a zod schema, raising a 400 with per-field messages on failure. */
export function parse(schema, data) {
  const result = schema.safeParse(data);
  if (result.success) return result.data;
  throw zodToHttp(result.error);
}

function zodToHttp(error) {
  const fields = {};
  for (const issue of error.issues) {
    const key = issue.path.join('.') || '_';
    if (!fields[key]) fields[key] = issue.message;
  }
  return new HttpError(400, 'Please correct the highlighted fields.', { code: 'validation', fields });
}

// Unique-constraint names mapped to the form field they belong to.
const UNIQUE_FIELDS = {
  dealers_mobile_key: ['mobile', 'A dealer with this mobile number already exists.'],
  dealers_email_key: ['email', 'A dealer with this email address already exists.'],
  dealers_gst_number_key: ['gstNumber', 'A dealer with this GST number already exists.'],
  admin_users_email_key: ['email', 'An admin with this email address already exists.'],
};

export function notFoundHandler(req, res) {
  res.status(404).json({ error: { message: 'Route not found' } });
}

// eslint-disable-next-line no-unused-vars
export function errorHandler(err, req, res, next) {
  let e = err;
  if (e instanceof ZodError) e = zodToHttp(e);
  if (e instanceof multer.MulterError) {
    e = new HttpError(400, e.code === 'LIMIT_FILE_SIZE' ? 'The file is too large.' : 'The upload was rejected.');
  }
  if (e?.code === '23505' && UNIQUE_FIELDS[e.constraint]) {
    const [field, message] = UNIQUE_FIELDS[e.constraint];
    e = new HttpError(409, message, { code: 'duplicate', fields: { [field]: message } });
  }
  if (e?.type === 'entity.parse.failed') e = new HttpError(400, 'Malformed JSON body.');
  if (e?.type === 'entity.too.large') e = new HttpError(413, 'Request body is too large.');

  if (e instanceof HttpError) {
    return res.status(e.status).json({ error: { message: e.message, code: e.code, fields: e.fields } });
  }
  console.error(`[error] ${req.method} ${req.originalUrl}`, err);
  res.status(500).json({
    error: { message: config.isProd ? 'Something went wrong. Please try again.' : String(err?.message || err) },
  });
}
