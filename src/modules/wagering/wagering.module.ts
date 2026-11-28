import { MikroOrmModule } from '@mikro-orm/nestjs';
import { Module } from '@nestjs/common';
import { Clock, FaultInjector, IdGenerator, UnitOfWork } from '../../shared/application/ports';
import { RuntimeSettings } from '../../shared/infrastructure/core.module';
import { EventOutbox, InboxRepository } from '../messaging/application/messaging.ports';
import { MessagingModule } from '../messaging/messaging.module';
import { OpenWalletUseCase } from './application/commands/open-wallet.use-case';
import { ProcessWagerTransactionUseCase } from './application/commands/process-wager-transaction.use-case';
import { ResolvePendingReferencesUseCase } from './application/commands/resolve-pending-references.use-case';
import {
  WagerTransactionRepository,
  WageringTelemetry,
  WalletLedgerRepository,
  WalletRepository,
} from './application/ports/wagering.ports';
import { TransactionQueries } from './application/queries/transaction.queries';
import { WalletQueries } from './application/queries/wallet.queries';
import { PendingReferencePolicy } from './domain/pending-reference-policy';
import {
  MikroOrmWagerTransactionRepository,
  MikroOrmWalletLedgerRepository,
  MikroOrmWalletRepository,
} from './infrastructure/persistence/mikro-orm-wagering.repositories';
import {
  LedgerEntrySchema,
  WagerTransactionSchema,
  WalletSchema,
} from './infrastructure/persistence/wagering.schemas';
import { PrometheusWageringTelemetry } from './infrastructure/telemetry/prometheus-wagering.telemetry';
import { PendingReferenceWorker } from './infrastructure/workers/pending-reference.worker';
import {
  ProvidersController,
  WageringTransactionsController,
  WalletsController,
} from './presentation/http/wagering.controllers';
import { WagerTransactionsSqsHandler } from './presentation/sqs/wager-transactions.handler';

const PENDING_REFERENCE_BATCH = 20;
const PENDING_REFERENCE_LEASE_MS = 30_000;

@Module({
  imports: [
    MessagingModule,
    MikroOrmModule.forFeature([WalletSchema, WagerTransactionSchema, LedgerEntrySchema]),
  ],
  controllers: [WalletsController, WageringTransactionsController, ProvidersController],
  providers: [
    { provide: WalletRepository, useClass: MikroOrmWalletRepository },
    { provide: WagerTransactionRepository, useClass: MikroOrmWagerTransactionRepository },
    { provide: WalletLedgerRepository, useClass: MikroOrmWalletLedgerRepository },
    { provide: WageringTelemetry, useClass: PrometheusWageringTelemetry },
    {
      provide: PendingReferencePolicy,
      useFactory: (settings: RuntimeSettings) =>
        new PendingReferencePolicy({
          ttlMs: settings.pendingReferenceTtlMs,
          baseDelayMs: settings.pendingReferenceBaseDelayMs,
          maxDelayMs: settings.pendingReferenceMaxDelayMs,
        }),
      inject: [RuntimeSettings],
    },
    {
      provide: OpenWalletUseCase,
      useFactory: (
        uow: UnitOfWork,
        wallets: WalletRepository,
        transactions: WagerTransactionRepository,
        ledger: WalletLedgerRepository,
        outbox: EventOutbox,
        ids: IdGenerator,
        clock: Clock,
      ) => new OpenWalletUseCase(uow, wallets, transactions, ledger, outbox, ids, clock),
      inject: [
        UnitOfWork,
        WalletRepository,
        WagerTransactionRepository,
        WalletLedgerRepository,
        EventOutbox,
        IdGenerator,
        Clock,
      ],
    },
    {
      provide: ProcessWagerTransactionUseCase,
      useFactory: (
        uow: UnitOfWork,
        wallets: WalletRepository,
        transactions: WagerTransactionRepository,
        ledger: WalletLedgerRepository,
        inbox: InboxRepository,
        outbox: EventOutbox,
        policy: PendingReferencePolicy,
        telemetry: WageringTelemetry,
        faults: FaultInjector,
        ids: IdGenerator,
        clock: Clock,
      ) =>
        new ProcessWagerTransactionUseCase(
          uow,
          wallets,
          transactions,
          ledger,
          inbox,
          outbox,
          policy,
          telemetry,
          faults,
          ids,
          clock,
        ),
      inject: [
        UnitOfWork,
        WalletRepository,
        WagerTransactionRepository,
        WalletLedgerRepository,
        InboxRepository,
        EventOutbox,
        PendingReferencePolicy,
        WageringTelemetry,
        FaultInjector,
        IdGenerator,
        Clock,
      ],
    },
    {
      provide: ResolvePendingReferencesUseCase,
      useFactory: (
        uow: UnitOfWork,
        wallets: WalletRepository,
        transactions: WagerTransactionRepository,
        ledger: WalletLedgerRepository,
        outbox: EventOutbox,
        policy: PendingReferencePolicy,
        telemetry: WageringTelemetry,
        ids: IdGenerator,
        clock: Clock,
      ) =>
        new ResolvePendingReferencesUseCase(
          uow,
          wallets,
          transactions,
          ledger,
          outbox,
          policy,
          telemetry,
          ids,
          clock,
          { batchSize: PENDING_REFERENCE_BATCH, leaseMs: PENDING_REFERENCE_LEASE_MS },
        ),
      inject: [
        UnitOfWork,
        WalletRepository,
        WagerTransactionRepository,
        WalletLedgerRepository,
        EventOutbox,
        PendingReferencePolicy,
        WageringTelemetry,
        IdGenerator,
        Clock,
      ],
    },
    {
      provide: WalletQueries,
      useFactory: (
        uow: UnitOfWork,
        wallets: WalletRepository,
        ledger: WalletLedgerRepository,
        telemetry: WageringTelemetry,
      ) => new WalletQueries(uow, wallets, ledger, telemetry),
      inject: [UnitOfWork, WalletRepository, WalletLedgerRepository, WageringTelemetry],
    },
    {
      provide: TransactionQueries,
      useFactory: (uow: UnitOfWork, transactions: WagerTransactionRepository) =>
        new TransactionQueries(uow, transactions),
      inject: [UnitOfWork, WagerTransactionRepository],
    },
    WagerTransactionsSqsHandler,
    PendingReferenceWorker,
  ],
})
export class WageringModule {}
