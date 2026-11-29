import type { Clock, IdGenerator, UnitOfWork } from '../../../../shared/application/ports';
import type { EventOutbox } from '../../../messaging/application/messaging.ports';
import type { PendingReferencePolicy } from '../../domain/pending-reference-policy';
import { settleTransaction } from '../../domain/transaction-settlement';
import type { WagerTransaction } from '../../domain/transaction/wager-transaction';
import { WagerTransactionStatus } from '../../domain/transaction/wager-transaction-kind';
import type {
  PendingReferenceClaim,
  WagerTransactionRepository,
  WageringTelemetry,
  WalletLedgerRepository,
  WalletRepository,
} from '../ports/wagering.ports';
import { lookUpReference } from '../reference-lookup';
import { eventContextFactory } from '../settlement-events';
import { SettlementRecorder } from '../settlement-recorder';

export type PendingResolution = WagerTransactionStatus | 'skipped';

interface Settled {
  transaction: WagerTransaction;
  status: WagerTransactionStatus;
}

export interface ResolvePendingReferencesOptions {
  batchSize: number;
  leaseMs: number;
}

export class ResolvePendingReferencesUseCase {
  private readonly recorder: SettlementRecorder;

  constructor(
    private readonly uow: UnitOfWork,
    private readonly wallets: WalletRepository,
    private readonly transactions: WagerTransactionRepository,
    ledger: WalletLedgerRepository,
    outbox: EventOutbox,
    private readonly policy: PendingReferencePolicy,
    private readonly telemetry: WageringTelemetry,
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
    private readonly options: ResolvePendingReferencesOptions,
  ) {
    this.recorder = new SettlementRecorder({ wallets, ledger, outbox });
  }

  async claim(): Promise<PendingReferenceClaim[]> {
    const now = this.clock.now();
    return this.uow.run(() =>
      this.transactions.claimDuePendingReferences(
        now,
        new Date(now.getTime() + this.options.leaseMs),
        this.options.batchSize,
      ),
    );
  }

  async resolve(claim: PendingReferenceClaim): Promise<PendingResolution> {
    const startedAt = performance.now();
    const settled = await this.uow.run(() => this.settle(claim));
    if (settled === undefined) {
      return 'skipped';
    }
    this.report(settled, startedAt);
    return settled.status;
  }

  private async settle(claim: PendingReferenceClaim): Promise<Settled | undefined> {
    const now = this.clock.now();
    const wallet = await this.wallets.lockById(claim.walletId);
    const transaction = await this.transactions.findById(claim.transactionId);
    if (
      wallet === undefined ||
      transaction === undefined ||
      transaction.status !== WagerTransactionStatus.PendingReference ||
      transaction.referenceExternalTransactionId === undefined
    ) {
      return undefined;
    }
    const { reference, referenceReversals } = await lookUpReference(this.transactions, transaction);
    const previousVersion = wallet.version;
    const outcome = settleTransaction({
      transaction,
      wallet,
      reference,
      referenceReversals,
      referenceDeadlineReached: this.policy.isExpired(transaction, now),
      nextReferenceAttemptAt: this.policy.nextAttemptAt(transaction, now),
      entryId: this.ids.next(),
      now,
    });
    await this.transactions.update(transaction);
    await this.recorder.record({
      transaction,
      wallet,
      previousVersion,
      outcome,
      context: eventContextFactory(this.ids, {
        correlationId: transaction.correlationId ?? this.ids.next(),
        causationId: transaction.id,
        occurredAt: now,
      }),
      announcePending: false,
    });
    return { transaction, status: outcome.status };
  }

  private report({ transaction, status }: Settled, startedAt: number): void {
    if (status === WagerTransactionStatus.PendingReference) {
      return;
    }
    this.telemetry.transactionSettled({
      transactionId: transaction.id,
      walletId: transaction.walletId,
      providerId: transaction.providerId,
      kind: transaction.kind,
      status,
      failureCode: transaction.failureCode,
      channel: 'worker',
      correlationId: transaction.correlationId,
      messageId: undefined,
      durationSeconds: (performance.now() - startedAt) / 1000,
    });
  }
}
