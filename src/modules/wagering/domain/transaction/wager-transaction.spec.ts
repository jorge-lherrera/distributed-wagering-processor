import { describe, expect, test } from 'bun:test';
import { DomainValidationError } from '../../../../shared/domain/domain-error';
import { Money } from '../../../../shared/domain/money';
import {
  type CreateWagerTransactionProps,
  InvalidTransactionStateError,
  WagerTransaction,
} from './wager-transaction';
import {
  FailureCode,
  LedgerDirection,
  type ProviderWagerTransactionKind,
  WagerTransactionKind,
  WagerTransactionStatus,
} from './wager-transaction-kind';

const brl = (amount: string) => Money.from({ amount, currency: 'BRL' });
const at = new Date('2026-11-27T12:00:00.000Z');

function props(
  kind: ProviderWagerTransactionKind,
  overrides: Partial<CreateWagerTransactionProps> = {},
): CreateWagerTransactionProps {
  return {
    id: `id-${kind}`,
    providerId: 'provider-a',
    externalTransactionId: `ext-${kind}`,
    idempotencyKey: `provider-a:ext-${kind}`,
    payloadHash: 'hash',
    walletId: 'w',
    playerId: 'p',
    roundId: 'r',
    gameId: 'g',
    kind,
    money: brl('10.00'),
    referenceExternalTransactionId: undefined,
    createdAt: at,
    correlationId: 'corr-1',
    ...overrides,
  };
}

describe('WagerTransaction', () => {
  test('is born PENDING and validates the reference requirement per kind', () => {
    expect(WagerTransaction.create(props(WagerTransactionKind.Bet)).status).toBe(
      WagerTransactionStatus.Pending,
    );
    expect(() => WagerTransaction.create(props(WagerTransactionKind.Refund))).toThrow(
      DomainValidationError,
    );
    expect(() => WagerTransaction.create(props(WagerTransactionKind.Rollback))).toThrow(
      DomainValidationError,
    );
    expect(() =>
      WagerTransaction.create(
        props(WagerTransactionKind.Bet, { referenceExternalTransactionId: 'x' }),
      ),
    ).toThrow(DomainValidationError);
    expect(
      WagerTransaction.create(
        props(WagerTransactionKind.Win, { referenceExternalTransactionId: 'x' }),
      ).requiresReference(),
    ).toBe(false);
  });

  test('OPENING cannot be created from provider input', () => {
    expect(() =>
      WagerTransaction.create(
        props(WagerTransactionKind.Opening as unknown as ProviderWagerTransactionKind),
      ),
    ).toThrow(DomainValidationError);
  });

  test('zero amounts are only valid for LOSS', () => {
    expect(() =>
      WagerTransaction.create(props(WagerTransactionKind.Bet, { money: brl('0.00') })),
    ).toThrow(DomainValidationError);
    const loss = WagerTransaction.create(props(WagerTransactionKind.Loss, { money: brl('0.00') }));
    expect(loss.affectsBalance()).toBe(false);
  });

  test('terminal states cannot transition', () => {
    const transaction = WagerTransaction.create(props(WagerTransactionKind.Bet));
    transaction.markProcessed(undefined, at, brl('90.00'));
    expect(transaction.isTerminal()).toBe(true);
    expect(() => transaction.reject(FailureCode.InsufficientFunds, at, undefined)).toThrow(
      InvalidTransactionStateError,
    );
    expect(() => transaction.markPendingReference(at, undefined)).toThrow(
      InvalidTransactionStateError,
    );
    const rejected = WagerTransaction.create(props(WagerTransactionKind.Bet));
    rejected.reject(FailureCode.InsufficientFunds, at, brl('1.00'));
    expect(() => rejected.markProcessed(undefined, at, brl('1.00'))).toThrow(
      InvalidTransactionStateError,
    );
    const failed = WagerTransaction.create(props(WagerTransactionKind.Bet));
    failed.fail(FailureCode.ProcessingFailed, at);
    expect(() => failed.fail(FailureCode.ProcessingFailed, at)).toThrow(
      InvalidTransactionStateError,
    );
  });

  test('PENDING_REFERENCE can be rescheduled and counts attempts', () => {
    const transaction = WagerTransaction.create(
      props(WagerTransactionKind.Refund, { referenceExternalTransactionId: 'bet' }),
    );
    transaction.markPendingReference(new Date(at.getTime() + 1000), brl('5.00'));
    expect(transaction.attempts).toBe(0);
    transaction.markPendingReference(new Date(at.getTime() + 2000), brl('5.00'));
    expect(transaction.attempts).toBe(1);
    transaction.markProcessed('ref-id', at, brl('15.00'));
    expect(transaction.referenceTransactionId).toBe('ref-id');
    expect(transaction.nextAttemptAt).toBeUndefined();
  });

  test('ledger direction per kind, ROLLBACK inverts its reference', () => {
    const bet = WagerTransaction.create(props(WagerTransactionKind.Bet));
    const win = WagerTransaction.create(props(WagerTransactionKind.Win));
    const rollback = WagerTransaction.create(
      props(WagerTransactionKind.Rollback, { referenceExternalTransactionId: 'x' }),
    );
    expect(bet.ledgerDirectionFor()).toBe(LedgerDirection.Debit);
    expect(win.ledgerDirectionFor()).toBe(LedgerDirection.Credit);
    expect(rollback.ledgerDirectionFor(bet)).toBe(LedgerDirection.Credit);
    expect(rollback.ledgerDirectionFor(win)).toBe(LedgerDirection.Debit);
    expect(() =>
      WagerTransaction.create(props(WagerTransactionKind.Loss)).ledgerDirectionFor(),
    ).toThrow(DomainValidationError);
  });

  test('the internal provider id is reserved for OPENING transactions', () => {
    expect(() =>
      WagerTransaction.create(props(WagerTransactionKind.Bet, { providerId: 'internal' })),
    ).toThrow(DomainValidationError);
  });

  test('keeps the correlation id of the request that created it', () => {
    expect(WagerTransaction.create(props(WagerTransactionKind.Bet)).correlationId).toBe('corr-1');
  });

  test('matchesPayload compares the stored hash', () => {
    const transaction = WagerTransaction.create(props(WagerTransactionKind.Bet));
    expect(transaction.matchesPayload('hash')).toBe(true);
    expect(transaction.matchesPayload('other')).toBe(false);
  });
});
