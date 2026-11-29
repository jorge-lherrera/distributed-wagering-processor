import {
  ConflictError,
  NotFoundError,
  TransientInfrastructureError,
  UniqueConstraintViolationError,
} from '../../../../shared/application/errors';
import type {
  Clock,
  FaultInjector,
  IdGenerator,
  UnitOfWork,
} from '../../../../shared/application/ports';
import type { Money } from '../../../../shared/domain/money';
import type {
  EventOutbox,
  InboxReceipt,
  InboxRepository,
} from '../../../messaging/application/messaging.ports';
import type { PendingReferencePolicy } from '../../domain/pending-reference-policy';
import { settleTransaction } from '../../domain/transaction-settlement';
import { WagerTransaction } from '../../domain/transaction/wager-transaction';
import type { ProviderWagerTransactionKind } from '../../domain/transaction/wager-transaction-kind';
import { computePayloadHash } from '../payload-hash';
import type {
  Channel,
  WagerTransactionRepository,
  WageringTelemetry,
  WalletLedgerRepository,
  WalletRepository,
} from '../ports/wagering.ports';
import { lookUpReference } from '../reference-lookup';
import { eventContextFactory } from '../settlement-events';
import { SettlementRecorder } from '../settlement-recorder';
import { type TransactionResult, toTransactionResult } from '../views';

export interface WagerTransactionInput {
  providerId: string;
  externalTransactionId: string;
  playerId: string;
  walletId: string;
  roundId: string;
  gameId: string;
  kind: ProviderWagerTransactionKind;
  money: Money;
  referenceExternalTransactionId: string | undefined;
}

export interface ProcessWagerTransactionCommand extends WagerTransactionInput {
  idempotencyKey: string;
  correlationId: string;
  causationId: string | undefined;
  channel: Channel;
  inbox: InboxReceipt | undefined;
}

export type ProcessWagerTransactionOutcome =
  | { type: 'result'; result: TransactionResult }
  | { type: 'duplicate-message' };

const IDEMPOTENCY_RACE_CONSTRAINTS: ReadonlySet<string> = new Set([
  'uq_wager_transactions__provider_idempotency_key',
  'uq_wager_transactions__provider_external',
  'uq_wager_transactions__single_reversal',
]);

export function wagerBusinessFields(input: WagerTransactionInput): Record<string, unknown> {
  return {
    providerId: input.providerId,
    externalTransactionId: input.externalTransactionId,
    playerId: input.playerId,
    walletId: input.walletId,
    roundId: input.roundId,
    gameId: input.gameId,
    kind: input.kind,
    money: input.money.toJSON(),
    referenceExternalTransactionId: input.referenceExternalTransactionId,
  };
}

function isIdempotencyRace(error: unknown): boolean {
  return (
    error instanceof UniqueConstraintViolationError &&
    error.constraint !== undefined &&
    IDEMPOTENCY_RACE_CONSTRAINTS.has(error.constraint)
  );
}

export class ProcessWagerTransactionUseCase {
  private readonly recorder: SettlementRecorder;

  constructor(
    private readonly uow: UnitOfWork,
    private readonly wallets: WalletRepository,
    private readonly transactions: WagerTransactionRepository,
    ledger: WalletLedgerRepository,
    private readonly inbox: InboxRepository,
    outbox: EventOutbox,
    private readonly policy: PendingReferencePolicy,
    private readonly telemetry: WageringTelemetry,
    private readonly faults: FaultInjector,
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
  ) {
    this.recorder = new SettlementRecorder({ wallets, ledger, outbox });
  }

  async execute(command: ProcessWagerTransactionCommand): Promise<ProcessWagerTransactionOutcome> {
    const payloadHash = computePayloadHash(wagerBusinessFields(command));
    const startedAt = performance.now();
    const outcome = await this.processRetryingIdempotencyRace(command, payloadHash);
    this.report(command, outcome, startedAt);
    return outcome;
  }

  private async processRetryingIdempotencyRace(
    command: ProcessWagerTransactionCommand,
    payloadHash: string,
  ): Promise<ProcessWagerTransactionOutcome> {
    try {
      return await this.uow.run(() => this.process(command, payloadHash));
    } catch (error) {
      if (!isIdempotencyRace(error)) {
        throw error;
      }
    }
    try {
      return await this.uow.run(() => this.process(command, payloadHash));
    } catch (error) {
      if (!isIdempotencyRace(error)) {
        throw error;
      }
      throw new TransientInfrastructureError(
        'The same transaction is being submitted concurrently; retry with the same Idempotency-Key',
        'idempotency-race',
        { cause: error },
      );
    }
  }

  private report(
    command: ProcessWagerTransactionCommand,
    outcome: ProcessWagerTransactionOutcome,
    startedAt: number,
  ): void {
    if (outcome.type !== 'result') {
      return;
    }
    const { result } = outcome;
    const trace = {
      transactionId: result.transactionId,
      walletId: command.walletId,
      providerId: command.providerId,
      status: result.status,
      channel: command.channel,
      correlationId: command.correlationId,
      messageId: command.inbox?.messageId,
    };
    if (result.idempotentReplay) {
      this.telemetry.idempotentReplay(trace);
      return;
    }
    this.telemetry.transactionSettled({
      ...trace,
      kind: command.kind,
      failureCode: result.failureCode,
      durationSeconds: (performance.now() - startedAt) / 1000,
    });
  }

  private async process(
    command: ProcessWagerTransactionCommand,
    payloadHash: string,
  ): Promise<ProcessWagerTransactionOutcome> {
    const now = this.clock.now();
    if (await this.isDuplicateMessage(command.inbox, now)) {
      this.telemetry.duplicateDetected('inbox');
      return { type: 'duplicate-message' };
    }

    const wallet = await this.wallets.lockById(command.walletId);
    if (wallet === undefined) {
      throw new NotFoundError('WALLET_NOT_FOUND', `Wallet ${command.walletId} not found`);
    }

    const existing =
      (await this.transactions.findByIdempotencyKey(command.providerId, command.idempotencyKey)) ??
      (await this.transactions.findByExternalId(command.providerId, command.externalTransactionId));
    if (existing !== undefined) {
      return this.replayExisting(existing, command, payloadHash);
    }

    const transaction = WagerTransaction.create({
      id: this.ids.next(),
      providerId: command.providerId,
      externalTransactionId: command.externalTransactionId,
      idempotencyKey: command.idempotencyKey,
      payloadHash,
      walletId: command.walletId,
      playerId: command.playerId,
      roundId: command.roundId,
      gameId: command.gameId,
      kind: command.kind,
      money: command.money,
      referenceExternalTransactionId: command.referenceExternalTransactionId,
      createdAt: now,
      correlationId: command.correlationId,
    });
    const { reference, referenceReversals } = await lookUpReference(this.transactions, transaction);
    const previousVersion = wallet.version;
    const outcome = settleTransaction({
      transaction,
      wallet,
      reference,
      referenceReversals,
      referenceDeadlineReached: false,
      nextReferenceAttemptAt: this.policy.nextAttemptAt(transaction, now),
      entryId: this.ids.next(),
      now,
    });

    await this.transactions.insert(transaction);
    await this.recorder.record({
      transaction,
      wallet,
      previousVersion,
      outcome,
      context: eventContextFactory(this.ids, {
        correlationId: command.correlationId,
        causationId: command.causationId,
        occurredAt: now,
      }),
      announcePending: true,
    });
    this.faults.hit('process-transaction:before-commit');
    return { type: 'result', result: toTransactionResult(transaction, false) };
  }

  private async isDuplicateMessage(receipt: InboxReceipt | undefined, now: Date): Promise<boolean> {
    if (receipt === undefined) {
      return false;
    }
    const registration = await this.inbox.register(receipt, now);
    if (registration === 'payload-conflict') {
      throw new ConflictError(
        'INBOX_PAYLOAD_CONFLICT',
        `Message ${receipt.messageId} was already received with a different payload`,
      );
    }
    return registration === 'duplicate';
  }

  private replayExisting(
    existing: WagerTransaction,
    command: ProcessWagerTransactionCommand,
    payloadHash: string,
  ): ProcessWagerTransactionOutcome {
    if (
      existing.idempotencyKey !== command.idempotencyKey ||
      !existing.matchesPayload(payloadHash)
    ) {
      throw new ConflictError(
        'IDEMPOTENCY_CONFLICT',
        'The idempotency key or provider transaction was already used with a different payload',
      );
    }
    return { type: 'result', result: toTransactionResult(existing, true) };
  }
}
