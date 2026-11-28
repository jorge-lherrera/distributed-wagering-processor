export abstract class ApplicationError extends Error {
  abstract readonly code: string;

  protected constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class NotFoundError extends ApplicationError {
  constructor(
    readonly code: 'WALLET_NOT_FOUND' | 'TRANSACTION_NOT_FOUND',
    message: string,
  ) {
    super(message);
  }
}

export class ConflictError extends ApplicationError {
  constructor(
    readonly code: 'IDEMPOTENCY_CONFLICT' | 'WALLET_ALREADY_EXISTS' | 'INBOX_PAYLOAD_CONFLICT',
    message: string,
  ) {
    super(message);
  }
}

export class InvalidRequestError extends ApplicationError {
  constructor(
    readonly code: 'INVALID_PAYLOAD' | 'INVALID_CURSOR' | 'IDEMPOTENCY_KEY_REQUIRED',
    message: string,
  ) {
    super(message);
  }
}

export class TransientInfrastructureError extends ApplicationError {
  readonly code = 'SERVICE_UNAVAILABLE';

  constructor(
    message: string,
    readonly reason: string,
    options?: { cause?: unknown },
  ) {
    super(message);
    if (options?.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}

export class UniqueConstraintViolationError extends ApplicationError {
  readonly code = 'UNIQUE_VIOLATION';

  constructor(readonly constraint: string | undefined) {
    super(`Unique constraint violated: ${constraint ?? 'unknown'}`);
  }
}
