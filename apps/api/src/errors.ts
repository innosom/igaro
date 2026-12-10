export class AppError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    /** Additive, fixed-vocabulary members of the error envelope (e.g. `details`, `draftId`). Never client input. */
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

/** 429 with a Retry-After header (set by the error handler). */
export class RateLimitedError extends AppError {
  constructor(readonly retryAfterSeconds: number) {
    super(429, 'RATE_LIMITED', 'Too many requests');
  }
}

/** ADR 0069 D7: every write on an erased holder or its credentials answers this (409 HOLDER_ERASED). */
export const holderErased = (): AppError => new AppError(409, 'HOLDER_ERASED', 'This holder has been erased');

/** Unknown id or another tenant's id. Always 404, never 403, so existence is not revealed. */
export class NotFoundError extends AppError {
  constructor(message = 'Not found') {
    super(404, 'NOT_FOUND', message);
  }
}
