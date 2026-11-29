import { describe, expect, test } from 'bun:test';
import { Money } from '../../../shared/domain/money';
import { PendingReferencePolicy } from './pending-reference-policy';
import { type ReferenceReversal, settleTransaction } from './transaction-settlement';
import { WagerTransaction } from './transaction/wager-transaction';
import {
  FailureCode,
  LedgerDirection,
  type ProviderWagerTransactionKind,
  WagerTransactionKind,
  WagerTransactionStatus,
} from './transaction/wager-transaction-kind';
import { Wallet } from './wallet/wallet';

const brl = (amount: string) => Money.from({ amount, currency: 'BRL' });
const now = new Date('2026-11-27T12:00:00.000Z');
let sequence = 0;

function wallet(amount: string): Wallet {
  return Wallet.open({
    id: 'w',
    playerId: 'p',
    initialBalance: brl(amount),
    openingTransactionId: 'o',
    openingEntryId: 'oe',
    at: now,
  }).wallet;
}

function transaction(
  kind: ProviderWagerTransactionKind,
  amount: string,
  overrides: Partial<Parameters<typeof WagerTransaction.create>[0]> = {},
): WagerTransaction {
  sequence += 1;
  return WagerTransaction.create({
    id: `t-${sequence}`,
    providerId: 'provider-a',
    externalTransactionId: `ext-${sequence}`,
    idempotencyKey: `provider-a:ext-${sequence}`,
    payloadHash: 'h',
    walletId: 'w',
    playerId: 'p',
    roundId: 'r',
    gameId: 'g',
    kind,
    money: brl(amount),
    referenceExternalTransactionId: undefined,
    createdAt: now,
    correlationId: 'corr-1',
    ...overrides,
  });
}

function processed(
  kind: ProviderWagerTransactionKind,
  amount: string,
  target: Wallet,
): WagerTransaction {
  const subject = transaction(kind, amount);
  settle(subject, target);
  expect(subject.status).toBe(WagerTransactionStatus.Processed);
  return subject;
}

function settle(
  subject: WagerTransaction,
  target: Wallet,
  reference?: WagerTransaction,
  reversals: ReferenceReversal[] = [],
  deadlineReached = false,
) {
  return settleTransaction({
    transaction: subject,
    wallet: target,
    reference,
    referenceReversals: reversals,
    referenceDeadlineReached: deadlineReached,
    nextReferenceAttemptAt: new Date(now.getTime() + 1000),
    entryId: `e-${sequence}`,
    now,
  });
}

function reversalOf(
  kind: ProviderWagerTransactionKind,
  reference: WagerTransaction,
  amount?: string,
) {
  return transaction(kind, amount ?? reference.money.amount, {
    referenceExternalTransactionId: reference.externalTransactionId,
  });
}

describe('settleTransaction', () => {
  test('BET debits with one DEBIT entry; insufficient funds is a rejection without entry', () => {
    const target = wallet('100.00');
    const bet = transaction(WagerTransactionKind.Bet, '80.00');
    const outcome = settle(bet, target);
    expect(outcome).toMatchObject({ status: WagerTransactionStatus.Processed });
    expect(outcome.status === WagerTransactionStatus.Processed && outcome.entry?.direction).toBe(
      LedgerDirection.Debit,
    );
    expect(bet.observedBalance?.amount).toBe('20.00');

    const second = transaction(WagerTransactionKind.Bet, '80.00');
    expect(settle(second, target)).toEqual({
      status: WagerTransactionStatus.Rejected,
      failureCode: FailureCode.InsufficientFunds,
    });
    expect(target.balance.amount).toBe('20.00');
    expect(target.version).toBe(2);
  });

  test('WIN credits, optionally referencing a BET of the same round', () => {
    const target = wallet('10.00');
    const bet = processed(WagerTransactionKind.Bet, '10.00', target);
    const win = transaction(WagerTransactionKind.Win, '35.00', {
      referenceExternalTransactionId: bet.externalTransactionId,
    });
    expect(settle(win, target, bet).status).toBe(WagerTransactionStatus.Processed);
    expect(target.balance.amount).toBe('35.00');
    expect(win.referenceTransactionId).toBe(bet.id);
  });

  test('LOSS is processed without moving the balance', () => {
    const target = wallet('10.00');
    const outcome = settle(transaction(WagerTransactionKind.Loss, '0.00'), target);
    expect(outcome).toEqual({ status: WagerTransactionStatus.Processed, entry: undefined });
    expect(target.version).toBe(1);
  });

  test('REFUND credits a processed BET once', () => {
    const target = wallet('50.00');
    const bet = processed(WagerTransactionKind.Bet, '20.00', target);
    expect(settle(reversalOf(WagerTransactionKind.Refund, bet), target, bet).status).toBe(
      WagerTransactionStatus.Processed,
    );
    expect(target.balance.amount).toBe('50.00');
    expect(
      settle(reversalOf(WagerTransactionKind.Refund, bet), target, bet, [
        { kind: WagerTransactionKind.Refund, stillEffective: true },
      ]),
    ).toEqual({
      status: WagerTransactionStatus.Rejected,
      failureCode: FailureCode.ReferenceAlreadyReversed,
    });
    expect(
      settle(reversalOf(WagerTransactionKind.Rollback, bet), target, bet, [
        { kind: WagerTransactionKind.Refund, stillEffective: true },
      ]),
    ).toEqual({
      status: WagerTransactionStatus.Rejected,
      failureCode: FailureCode.ReferenceAlreadyReversed,
    });
    expect(target.balance.amount).toBe('50.00');
  });

  test('ROLLBACK inverts its reference; overdraw is rejected with its own code', () => {
    const target = wallet('10.00');
    const win = processed(WagerTransactionKind.Win, '50.00', target);
    processed(WagerTransactionKind.Bet, '55.00', target);
    expect(settle(reversalOf(WagerTransactionKind.Rollback, win), target, win)).toEqual({
      status: WagerTransactionStatus.Rejected,
      failureCode: FailureCode.ReversalWouldOverdraw,
    });
    const rich = wallet('100.00');
    const bigWin = processed(WagerTransactionKind.Win, '50.00', rich);
    expect(settle(reversalOf(WagerTransactionKind.Rollback, bigWin), rich, bigWin).status).toBe(
      WagerTransactionStatus.Processed,
    );
    expect(rich.balance.amount).toBe('100.00');
  });

  test('reference rules: kind, amount, round, owner and state', () => {
    const target = wallet('100.00');
    const bet = processed(WagerTransactionKind.Bet, '10.00', target);
    const win = processed(WagerTransactionKind.Win, '10.00', target);
    const expectRejection = (
      subject: WagerTransaction,
      reference: WagerTransaction,
      code: FailureCode,
    ) =>
      expect(settle(subject, target, reference)).toEqual({
        status: WagerTransactionStatus.Rejected,
        failureCode: code,
      });

    expectRejection(
      reversalOf(WagerTransactionKind.Refund, win),
      win,
      FailureCode.ReferenceKindNotAllowed,
    );
    expectRejection(
      reversalOf(WagerTransactionKind.Refund, bet, '9.99'),
      bet,
      FailureCode.ReferenceAmountMismatch,
    );
    expectRejection(
      transaction(WagerTransactionKind.Refund, '10.00', {
        referenceExternalTransactionId: bet.externalTransactionId,
        roundId: 'other',
      }),
      bet,
      FailureCode.ReferenceMismatch,
    );
    const rejected = transaction(WagerTransactionKind.Bet, '1000.00');
    settle(rejected, target);
    expectRejection(
      reversalOf(WagerTransactionKind.Refund, rejected),
      rejected,
      FailureCode.ReferenceNotProcessed,
    );
  });

  test('missing reference waits, then expires as REFERENCE_NOT_FOUND', () => {
    const target = wallet('100.00');
    const refund = transaction(WagerTransactionKind.Refund, '10.00', {
      referenceExternalTransactionId: 'later',
    });
    expect(settle(refund, target)).toEqual({ status: WagerTransactionStatus.PendingReference });
    expect(refund.nextAttemptAt).toEqual(new Date(now.getTime() + 1000));
    expect(settle(refund, target, undefined, [], true)).toEqual({
      status: WagerTransactionStatus.Rejected,
      failureCode: FailureCode.ReferenceNotFound,
    });
  });

  test('currency and owner mismatches are rejected before anything else', () => {
    const target = wallet('100.00');
    const usd = transaction(WagerTransactionKind.Bet, '1.00', {
      money: Money.from({ amount: '1.00', currency: 'USD' }),
    });
    expect(settle(usd, target)).toEqual({
      status: WagerTransactionStatus.Rejected,
      failureCode: FailureCode.CurrencyMismatch,
    });
    const stranger = transaction(WagerTransactionKind.Bet, '1.00', { playerId: 'other' });
    expect(settle(stranger, target)).toEqual({
      status: WagerTransactionStatus.Rejected,
      failureCode: FailureCode.WalletPlayerMismatch,
    });
    expect(stranger.observedBalance).toBeUndefined();
  });
});

describe('settleTransaction — balance limit and pending replays', () => {
  test('a credit beyond the storable range is a BALANCE_LIMIT_EXCEEDED rejection, not a crash', () => {
    const target = wallet('99999999999999999.00');
    const win = transaction(WagerTransactionKind.Win, '1.00');
    expect(settle(win, target)).toEqual({
      status: WagerTransactionStatus.Rejected,
      failureCode: FailureCode.BalanceLimitExceeded,
    });
    expect(target.balance.amount).toBe('99999999999999999.00');
    expect(target.version).toBe(1);
    const fits = transaction(WagerTransactionKind.Win, '0.99');
    expect(settle(fits, target).status).toBe(WagerTransactionStatus.Processed);
    expect(target.balance.amount).toBe('99999999999999999.99');
  });

  test('a transaction kept waiting for its reference keeps the balance observed on arrival', () => {
    const target = wallet('100.00');
    const rollback = transaction(WagerTransactionKind.Rollback, '10.00', {
      referenceExternalTransactionId: 'missing-bet',
    });
    expect(settle(rollback, target).status).toBe(WagerTransactionStatus.PendingReference);
    expect(rollback.observedBalance?.amount).toBe('100.00');
    processed(WagerTransactionKind.Win, '40.00', target);
    expect(settle(rollback, target).status).toBe(WagerTransactionStatus.PendingReference);
    expect(rollback.attempts).toBe(1);
    expect(rollback.observedBalance?.amount).toBe('100.00');
  });
});

describe('PendingReferencePolicy', () => {
  const policy = new PendingReferencePolicy({
    ttlMs: 10_000,
    baseDelayMs: 1_000,
    maxDelayMs: 4_000,
  });

  test('exponential backoff capped and never beyond the deadline', () => {
    const subject = transaction(WagerTransactionKind.Refund, '1.00', {
      referenceExternalTransactionId: 'x',
    });
    expect(policy.nextAttemptAt(subject, now).getTime() - now.getTime()).toBe(1_000);
    subject.markPendingReference(now, undefined);
    subject.markPendingReference(now, undefined);
    subject.markPendingReference(now, undefined);
    subject.markPendingReference(now, undefined);
    expect(policy.nextAttemptAt(subject, now).getTime() - now.getTime()).toBe(4_000);
    const late = new Date(now.getTime() + 9_000);
    expect(policy.nextAttemptAt(subject, late)).toEqual(new Date(now.getTime() + 10_000));
    expect(policy.isExpired(subject, new Date(now.getTime() + 10_000))).toBe(true);
  });
});
