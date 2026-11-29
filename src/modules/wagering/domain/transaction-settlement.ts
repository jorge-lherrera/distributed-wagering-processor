import { assertNever, InvariantViolationError } from '../../../shared/domain/domain-error';
import { WagerTransaction } from './transaction/wager-transaction';
import {
  FailureCode,
  LedgerDirection,
  WagerTransactionKind,
  WagerTransactionStatus,
} from './transaction/wager-transaction-kind';
import type { Wallet } from './wallet/wallet';
import type { WalletLedgerEntry } from './wallet/wallet-ledger-entry';

export interface ReferenceReversal {
  kind: WagerTransactionKind;
  stillEffective: boolean;
}

export interface SettlementInput {
  transaction: WagerTransaction;
  wallet: Wallet;
  reference: WagerTransaction | undefined;
  referenceReversals: readonly ReferenceReversal[];
  referenceDeadlineReached: boolean;
  nextReferenceAttemptAt: Date;
  entryId: string;
  now: Date;
}

export type SettlementOutcome =
  | { status: WagerTransactionStatus.Processed; entry: WalletLedgerEntry | undefined }
  | { status: WagerTransactionStatus.Rejected; failureCode: FailureCode }
  | { status: WagerTransactionStatus.PendingReference };

type Decision =
  | { type: 'apply'; direction: LedgerDirection | undefined }
  | { type: 'reject'; failureCode: FailureCode }
  | { type: 'wait' };

const ALLOWED_REFERENCE_KINDS: Readonly<
  Partial<Record<WagerTransactionKind, readonly WagerTransactionKind[]>>
> = {
  [WagerTransactionKind.Win]: [WagerTransactionKind.Bet],
  [WagerTransactionKind.Loss]: [WagerTransactionKind.Bet],
  [WagerTransactionKind.Refund]: [WagerTransactionKind.Bet],
  [WagerTransactionKind.Rollback]: [
    WagerTransactionKind.Bet,
    WagerTransactionKind.Win,
    WagerTransactionKind.Refund,
  ],
};

const UNSETTLED_STATUSES: ReadonlySet<WagerTransactionStatus> = new Set([
  WagerTransactionStatus.Pending,
  WagerTransactionStatus.PendingReference,
]);

export function settleTransaction(input: SettlementInput): SettlementOutcome {
  const { transaction, wallet, now } = input;
  if (transaction.walletId !== wallet.id) {
    throw new InvariantViolationError('Transaction settled against a different wallet');
  }
  const decision = decide(input);
  switch (decision.type) {
    case 'wait':
      transaction.markPendingReference(input.nextReferenceAttemptAt, wallet.balance);
      return { status: WagerTransactionStatus.PendingReference };
    case 'reject': {
      const observed =
        decision.failureCode === FailureCode.WalletPlayerMismatch ? undefined : wallet.balance;
      transaction.reject(decision.failureCode, now, observed);
      return { status: WagerTransactionStatus.Rejected, failureCode: decision.failureCode };
    }
    case 'apply': {
      const entry =
        decision.direction === undefined
          ? undefined
          : wallet.move(decision.direction, transaction.money, {
              entryId: input.entryId,
              transactionId: transaction.id,
              at: now,
            });
      transaction.markProcessed(input.reference?.id, now, wallet.balance);
      return { status: WagerTransactionStatus.Processed, entry };
    }
    default:
      return assertNever(decision);
  }
}

function decide(input: SettlementInput): Decision {
  return (
    checkOwnership(input.transaction, input.wallet) ??
    checkReference(input) ??
    decideMovement(input.transaction, input.wallet, input.reference)
  );
}

function checkOwnership(transaction: WagerTransaction, wallet: Wallet): Decision | undefined {
  if (transaction.playerId !== wallet.playerId) {
    return reject(FailureCode.WalletPlayerMismatch);
  }
  if (transaction.money.currency !== wallet.currency) {
    return reject(FailureCode.CurrencyMismatch);
  }
  return undefined;
}

function checkReference(input: SettlementInput): Decision | undefined {
  const { transaction, reference } = input;
  if (transaction.referenceExternalTransactionId === undefined) {
    return undefined;
  }
  if (reference === undefined || UNSETTLED_STATUSES.has(reference.status)) {
    return awaitReference(reference, input.referenceDeadlineReached);
  }
  return (
    matchReference(transaction, reference) ??
    checkReversal(transaction, reference, input.referenceReversals)
  );
}

function awaitReference(
  reference: WagerTransaction | undefined,
  deadlineReached: boolean,
): Decision {
  if (!deadlineReached) {
    return { type: 'wait' };
  }
  return reject(
    reference === undefined ? FailureCode.ReferenceNotFound : FailureCode.ReferenceNotProcessed,
  );
}

function matchReference(
  transaction: WagerTransaction,
  reference: WagerTransaction,
): Decision | undefined {
  if (reference.status !== WagerTransactionStatus.Processed) {
    return reject(FailureCode.ReferenceNotProcessed);
  }
  if (!isFromSameRound(transaction, reference)) {
    return reject(FailureCode.ReferenceMismatch);
  }
  if (!ALLOWED_REFERENCE_KINDS[transaction.kind]?.includes(reference.kind)) {
    return reject(FailureCode.ReferenceKindNotAllowed);
  }
  return undefined;
}

function isFromSameRound(transaction: WagerTransaction, reference: WagerTransaction): boolean {
  return (
    reference.providerId === transaction.providerId &&
    reference.playerId === transaction.playerId &&
    reference.walletId === transaction.walletId &&
    reference.roundId === transaction.roundId &&
    reference.money.currency === transaction.money.currency
  );
}

function checkReversal(
  transaction: WagerTransaction,
  reference: WagerTransaction,
  reversals: readonly ReferenceReversal[],
): Decision | undefined {
  if (!transaction.isReversal()) {
    return undefined;
  }
  if (!transaction.money.equals(reference.money)) {
    return reject(FailureCode.ReferenceAmountMismatch);
  }
  const alreadyReversed = reversals.some(
    (reversal) => reversal.kind === transaction.kind || reversal.stillEffective,
  );
  return alreadyReversed ? reject(FailureCode.ReferenceAlreadyReversed) : undefined;
}

function decideMovement(
  transaction: WagerTransaction,
  wallet: Wallet,
  reference: WagerTransaction | undefined,
): Decision {
  if (!transaction.affectsBalance()) {
    return { type: 'apply', direction: undefined };
  }
  const direction = transaction.ledgerDirectionFor(reference);
  if (direction === LedgerDirection.Debit && !wallet.canDebit(transaction.money)) {
    return reject(
      transaction.isReversal() ? FailureCode.ReversalWouldOverdraw : FailureCode.InsufficientFunds,
    );
  }
  if (direction === LedgerDirection.Credit && !wallet.canCredit(transaction.money)) {
    return reject(FailureCode.BalanceLimitExceeded);
  }
  return { type: 'apply', direction };
}

function reject(failureCode: FailureCode): Decision {
  return { type: 'reject', failureCode };
}
