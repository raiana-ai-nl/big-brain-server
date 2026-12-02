/**
 * Application error taxonomy. Every error that reaches the HTTP layer is
 * rendered as a consistent JSON body: { statusCode, code, error, message, requestId, details? }.
 */
export type ErrorCode =
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'VALIDATION_FAILED'
  | 'PAYLOAD_TOO_LARGE'
  | 'UNSUPPORTED_MEDIA_TYPE'
  | 'CONFLICT'
  | 'DEVICE_INACTIVE'
  | 'QUEUE_FULL'
  | 'SHUTTING_DOWN'
  | 'DATABASE_ERROR'
  | 'NOT_READY'
  | 'TRANSCRIPTION_UNAVAILABLE'
  | 'UPSTREAM_ERROR'
  | 'INTERNAL';

export class AppError extends Error {
  readonly statusCode: number;
  readonly code: ErrorCode;
  readonly details: unknown;
  /** Seconds a client should wait before retrying (sets Retry-After). */
  readonly retryAfterSeconds: number | undefined;

  constructor(
    statusCode: number,
    code: ErrorCode,
    message: string,
    options: { details?: unknown; cause?: unknown; retryAfterSeconds?: number } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = options.details;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

export const unauthenticated = (message = 'Missing or invalid credentials') =>
  new AppError(401, 'UNAUTHENTICATED', message);

export const forbidden = (message = 'You do not have permission to perform this action') =>
  new AppError(403, 'FORBIDDEN', message);

export const notFound = (message = 'Resource not found') => new AppError(404, 'NOT_FOUND', message);

export const validationFailed = (message: string, details?: unknown) =>
  new AppError(400, 'VALIDATION_FAILED', message, { details });

export const conflict = (message: string, details?: unknown) =>
  new AppError(409, 'CONFLICT', message, { details });

/** Raised by the database queue when it refuses new work (backpressure). */
export class QueueFullError extends AppError {
  constructor(depth: number) {
    super(503, 'QUEUE_FULL', 'The server is busy; retry later', {
      details: { queueDepth: depth },
      retryAfterSeconds: 2,
    });
    this.name = 'QueueFullError';
  }
}

export class ShuttingDownError extends AppError {
  constructor() {
    super(503, 'SHUTTING_DOWN', 'The server is shutting down; retry later', { retryAfterSeconds: 5 });
    this.name = 'ShuttingDownError';
  }
}

export class DatabaseError extends AppError {
  constructor(message: string, cause?: unknown) {
    super(500, 'DATABASE_ERROR', message, { cause });
    this.name = 'DatabaseError';
  }
}
