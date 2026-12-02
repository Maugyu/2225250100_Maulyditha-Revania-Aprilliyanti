/** Format galat seragam: {"error": {"code", "message", "details"}} — sama dengan backend FastAPI. */

export class AppError extends Error {
  constructor(code, message, status = 400, details = null) {
    super(message);
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export function errorBody(code, message, details) {
  return { error: { code, message, details: details || [] } };
}

export const notFound = (message) => new AppError('NOT_FOUND', message, 404);

export function validationError(details, message = 'Data yang dikirim tidak valid.') {
  return new AppError('VALIDATION_ERROR', message, 422, details);
}
