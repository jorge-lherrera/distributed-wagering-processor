import type { IdGenerator } from '../../../shared/application/ports';
import { assertNever } from '../../../shared/domain/domain-error';
import type { EventContext, IntegrationEvent } from '../../../shared/domain/integration-event';
import {
  WagerTransactionPendingReference,
  WagerTransactionProcessed,
  WagerTransactionRejected,
  WalletBalanceChanged,
} from '../domain/events/wagering-events';
import type { SettlementOutcome } from '../domain/transaction-settlement';
import type { WagerTransaction } from '../domain/transaction/wager-transaction';
import { WagerTransactionStatus } from '../domain/transaction/wager-transaction-kind';
import type { Wallet } from '../domain/wallet/wallet';

export interface EventTrace {
  correlationId: string;
  causationId: string | undefined;
  occurredAt: Date;
}

export function eventContextFactory(ids: IdGenerator, trace: EventTrace): () => EventContext {
  return () => ({
    eventId: ids.next(),
    correlationId: trace.correlationId,
    causationId: trace.causationId,
    occurredAt: trace.occurredAt,
  });
}

export function settlementEvents(
  transaction: WagerTransaction,
  wallet: Wallet,
  outcome: SettlementOutcome,
  context: () => EventContext,
  options: { announcePending: boolean },
): IntegrationEvent<unknown>[] {
  switch (outcome.status) {
    case WagerTransactionStatus.Processed:
      return [
        WagerTransactionProcessed.from(transaction, context()),
        ...(outcome.entry === undefined
          ? []
          : [WalletBalanceChanged.from(wallet, outcome.entry, context())]),
      ];
    case WagerTransactionStatus.Rejected:
      return [WagerTransactionRejected.from(transaction, outcome.failureCode, context())];
    case WagerTransactionStatus.PendingReference: {
      const reference = transaction.referenceExternalTransactionId;
      const nextAttemptAt = transaction.nextAttemptAt;
      if (!options.announcePending || reference === undefined || nextAttemptAt === undefined) {
        return [];
      }
      return [
        WagerTransactionPendingReference.from(transaction, reference, nextAttemptAt, context()),
      ];
    }
    default:
      return assertNever(outcome);
  }
}
