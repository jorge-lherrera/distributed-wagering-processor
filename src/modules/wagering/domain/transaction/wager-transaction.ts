import {
  assertNever,
  DomainError,
  DomainValidationError,
} from '../../../../shared/domain/domain-error';
import type { Money } from '../../../../shared/domain/money';
import {
  type FailureCode,
  LedgerDirection,
  type ProviderWagerTransactionKind,
  WagerTransactionKind,
  WagerTransactionStatus,
} from './wager-transaction-kind';

export class InvalidTransactionStateError extends DomainError {
  readonly code = 'INVALID_TRANSACTION_STATE';

  constructor(from: WagerTransactionStatus, to: WagerTransactionStatus) {
    super(`Invalid transaction transition from ${from} to ${to}`);
  }
}

export interface WagerTransactionState {
  id: string;
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  payloadHash: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: Money;
  referenceExternalTransactionId: string | undefined;
  createdAt: Date;
  correlationId: string | undefined;
  status: WagerTransactionStatus;
  referenceTransactionId: string | undefined;
  failureCode: FailureCode | undefined;
  observedBalance: Money | undefined;
  processedAt: Date | undefined;
  attempts: number;
  nextAttemptAt: Date | undefined;
}

export interface CreateWagerTransactionProps {
  id: string;
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  payloadHash: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: ProviderWagerTransactionKind;
  money: Money;
  referenceExternalTransactionId: string | undefined;
  createdAt: Date;
  correlationId: string;
}

export interface OpeningTransactionProps {
  id: string;
  walletId: string;
  playerId: string;
  money: Money;
  payloadHash: string;
  at: Date;
  correlationId: string;
}

export const INTERNAL_PROVIDER_ID = 'internal';
export const OPENING_ROUND_ID = 'wallet-opening';
export const OPENING_GAME_ID = 'wallet';

const TERMINAL_STATUSES: ReadonlySet<WagerTransactionStatus> = new Set([
  WagerTransactionStatus.Processed,
  WagerTransactionStatus.Rejected,
  WagerTransactionStatus.Failed,
]);

const ALLOWED_TRANSITIONS: Readonly<
  Record<WagerTransactionStatus, readonly WagerTransactionStatus[]>
> = {
  [WagerTransactionStatus.Pending]: [
    WagerTransactionStatus.PendingReference,
    WagerTransactionStatus.Processed,
    WagerTransactionStatus.Rejected,
    WagerTransactionStatus.Failed,
  ],
  [WagerTransactionStatus.PendingReference]: [
    WagerTransactionStatus.PendingReference,
    WagerTransactionStatus.Processed,
    WagerTransactionStatus.Rejected,
    WagerTransactionStatus.Failed,
  ],
  [WagerTransactionStatus.Processed]: [],
  [WagerTransactionStatus.Rejected]: [],
  [WagerTransactionStatus.Failed]: [],
};

const REFERENCE_REQUIRED: ReadonlySet<WagerTransactionKind> = new Set([
  WagerTransactionKind.Refund,
  WagerTransactionKind.Rollback,
]);

const REFERENCE_ALLOWED: ReadonlySet<WagerTransactionKind> = new Set([
  WagerTransactionKind.Win,
  WagerTransactionKind.Loss,
  WagerTransactionKind.Refund,
  WagerTransactionKind.Rollback,
]);

function assertProviderKind(props: CreateWagerTransactionProps): void {
  if ((props.kind as WagerTransactionKind) === WagerTransactionKind.Opening) {
    throw new DomainValidationError('OPENING transactions are internal');
  }
  if (props.providerId === INTERNAL_PROVIDER_ID) {
    throw new DomainValidationError(`Provider id "${INTERNAL_PROVIDER_ID}" is reserved`);
  }
}

function assertReference(props: CreateWagerTransactionProps): void {
  const reference = props.referenceExternalTransactionId;
  if (REFERENCE_REQUIRED.has(props.kind) && reference === undefined) {
    throw new DomainValidationError(`${props.kind} requires referenceExternalTransactionId`);
  }
  if (reference !== undefined && !REFERENCE_ALLOWED.has(props.kind)) {
    throw new DomainValidationError(`${props.kind} does not accept a reference`);
  }
  if (reference === props.externalTransactionId) {
    throw new DomainValidationError('A transaction cannot reference itself');
  }
}

function assertAmount(props: CreateWagerTransactionProps): void {
  if (props.kind !== WagerTransactionKind.Loss && !props.money.isPositive()) {
    throw new DomainValidationError(`${props.kind} amount must be greater than zero`);
  }
}

export class WagerTransaction {
  private constructor(
    public readonly id: string,
    public readonly providerId: string,
    public readonly externalTransactionId: string,
    public readonly idempotencyKey: string,
    public readonly payloadHash: string,
    public readonly walletId: string,
    public readonly playerId: string,
    public readonly roundId: string,
    public readonly gameId: string,
    public readonly kind: WagerTransactionKind,
    public readonly money: Money,
    public readonly referenceExternalTransactionId: string | undefined,
    public readonly createdAt: Date,
    public readonly correlationId: string | undefined,
    private _status: WagerTransactionStatus,
    private _referenceTransactionId: string | undefined,
    private _failureCode: FailureCode | undefined,
    private _observedBalance: Money | undefined,
    private _processedAt: Date | undefined,
    private _attempts: number,
    private _nextAttemptAt: Date | undefined,
  ) {}

  static create(props: CreateWagerTransactionProps): WagerTransaction {
    assertProviderKind(props);
    assertReference(props);
    assertAmount(props);
    return new WagerTransaction(
      props.id,
      props.providerId,
      props.externalTransactionId,
      props.idempotencyKey,
      props.payloadHash,
      props.walletId,
      props.playerId,
      props.roundId,
      props.gameId,
      props.kind,
      props.money,
      props.referenceExternalTransactionId,
      props.createdAt,
      props.correlationId,
      WagerTransactionStatus.Pending,
      undefined,
      undefined,
      undefined,
      undefined,
      0,
      undefined,
    );
  }

  static opening(props: OpeningTransactionProps): WagerTransaction {
    const externalId = `opening:${props.walletId}`;
    return new WagerTransaction(
      props.id,
      INTERNAL_PROVIDER_ID,
      externalId,
      externalId,
      props.payloadHash,
      props.walletId,
      props.playerId,
      OPENING_ROUND_ID,
      OPENING_GAME_ID,
      WagerTransactionKind.Opening,
      props.money,
      undefined,
      props.at,
      props.correlationId,
      WagerTransactionStatus.Pending,
      undefined,
      undefined,
      undefined,
      undefined,
      0,
      undefined,
    );
  }

  static rehydrate(state: WagerTransactionState): WagerTransaction {
    return new WagerTransaction(
      state.id,
      state.providerId,
      state.externalTransactionId,
      state.idempotencyKey,
      state.payloadHash,
      state.walletId,
      state.playerId,
      state.roundId,
      state.gameId,
      state.kind,
      state.money,
      state.referenceExternalTransactionId,
      state.createdAt,
      state.correlationId,
      state.status,
      state.referenceTransactionId,
      state.failureCode,
      state.observedBalance,
      state.processedAt,
      state.attempts,
      state.nextAttemptAt,
    );
  }

  get status(): WagerTransactionStatus {
    return this._status;
  }

  get referenceTransactionId(): string | undefined {
    return this._referenceTransactionId;
  }

  get failureCode(): FailureCode | undefined {
    return this._failureCode;
  }

  get observedBalance(): Money | undefined {
    return this._observedBalance;
  }

  get processedAt(): Date | undefined {
    return this._processedAt;
  }

  get attempts(): number {
    return this._attempts;
  }

  get nextAttemptAt(): Date | undefined {
    return this._nextAttemptAt;
  }

  markProcessed(
    referenceTransactionId: string | undefined,
    at: Date,
    observedBalance: Money,
  ): void {
    this.transitionTo(WagerTransactionStatus.Processed);
    this._referenceTransactionId = referenceTransactionId;
    this._observedBalance = observedBalance;
    this._processedAt = at;
    this._nextAttemptAt = undefined;
  }

  markPendingReference(nextAttemptAt: Date, observedBalance: Money | undefined): void {
    const wasPending = this._status === WagerTransactionStatus.PendingReference;
    this.transitionTo(WagerTransactionStatus.PendingReference);
    this._nextAttemptAt = nextAttemptAt;
    if (wasPending) {
      this._attempts += 1;
      return;
    }
    this._observedBalance = observedBalance;
  }

  reject(code: FailureCode, at: Date, observedBalance: Money | undefined): void {
    this.transitionTo(WagerTransactionStatus.Rejected);
    this._failureCode = code;
    this._observedBalance = observedBalance;
    this._processedAt = at;
    this._nextAttemptAt = undefined;
  }

  fail(code: FailureCode, at: Date): void {
    this.transitionTo(WagerTransactionStatus.Failed);
    this._failureCode = code;
    this._processedAt = at;
    this._nextAttemptAt = undefined;
  }

  isTerminal(): boolean {
    return TERMINAL_STATUSES.has(this._status);
  }

  affectsBalance(): boolean {
    return this.kind !== WagerTransactionKind.Loss;
  }

  requiresReference(): boolean {
    return REFERENCE_REQUIRED.has(this.kind);
  }

  isReversal(): boolean {
    return this.requiresReference();
  }

  matchesPayload(payloadHash: string): boolean {
    return this.payloadHash === payloadHash;
  }

  ledgerDirectionFor(reference?: WagerTransaction): LedgerDirection {
    switch (this.kind) {
      case WagerTransactionKind.Bet:
        return LedgerDirection.Debit;
      case WagerTransactionKind.Opening:
      case WagerTransactionKind.Win:
      case WagerTransactionKind.Refund:
        return LedgerDirection.Credit;
      case WagerTransactionKind.Rollback: {
        if (reference === undefined) {
          throw new DomainValidationError('ROLLBACK direction requires its reference');
        }
        return reference.ledgerDirectionFor() === LedgerDirection.Debit
          ? LedgerDirection.Credit
          : LedgerDirection.Debit;
      }
      case WagerTransactionKind.Loss:
        throw new DomainValidationError('LOSS does not move the balance');
      default:
        return assertNever(this.kind);
    }
  }

  private transitionTo(next: WagerTransactionStatus): void {
    if (!ALLOWED_TRANSITIONS[this._status].includes(next)) {
      throw new InvalidTransactionStateError(this._status, next);
    }
    this._status = next;
  }
}
