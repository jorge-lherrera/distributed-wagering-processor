export abstract class DomainError extends Error {
  abstract readonly code: string;

  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class DomainValidationError extends DomainError {
  readonly code = 'INVALID_PAYLOAD';
}

export class InvariantViolationError extends DomainError {
  readonly code = 'INVARIANT_VIOLATION';
}

export function assertNever(value: never): never {
  throw new InvariantViolationError(`Unexpected value: ${String(value)}`);
}
