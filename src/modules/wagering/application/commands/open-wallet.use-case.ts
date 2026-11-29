import {
  ConflictError,
  UniqueConstraintViolationError,
} from '../../../../shared/application/errors';
import type { Clock, IdGenerator, UnitOfWork } from '../../../../shared/application/ports';
import type { IntegrationEvent } from '../../../../shared/domain/integration-event';
import type { Money } from '../../../../shared/domain/money';
import type { EventOutbox } from '../../../messaging/application/messaging.ports';
import {
  WagerTransactionProcessed,
  WalletBalanceChanged,
} from '../../domain/events/wagering-events';
import { WagerTransaction } from '../../domain/transaction/wager-transaction';
import { Wallet } from '../../domain/wallet/wallet';
import { computePayloadHash } from '../payload-hash';
import type {
  WagerTransactionRepository,
  WalletLedgerRepository,
  WalletRepository,
} from '../ports/wagering.ports';
import { eventContextFactory } from '../settlement-events';
import { toWalletView, type WalletView } from '../views';

export interface OpenWalletCommand {
  playerId: string;
  initialBalance: Money;
  correlationId: string;
}

export const WALLET_OWNER_CURRENCY_CONSTRAINT = 'uq_wallets__player_id_currency';

export class OpenWalletUseCase {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly wallets: WalletRepository,
    private readonly transactions: WagerTransactionRepository,
    private readonly ledger: WalletLedgerRepository,
    private readonly outbox: EventOutbox,
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
  ) {}

  async execute(command: OpenWalletCommand): Promise<WalletView> {
    try {
      return await this.uow.run(() => this.open(command));
    } catch (error) {
      if (
        error instanceof UniqueConstraintViolationError &&
        error.constraint === WALLET_OWNER_CURRENCY_CONSTRAINT
      ) {
        throw new ConflictError(
          'WALLET_ALREADY_EXISTS',
          `Player already has a ${command.initialBalance.currency} wallet`,
        );
      }
      throw error;
    }
  }

  private async open(command: OpenWalletCommand): Promise<WalletView> {
    const now = this.clock.now();
    const walletId = this.ids.next();
    const openingTransactionId = this.ids.next();
    const { wallet, openingEntry } = Wallet.open({
      id: walletId,
      playerId: command.playerId,
      initialBalance: command.initialBalance,
      openingTransactionId,
      openingEntryId: this.ids.next(),
      at: now,
    });
    await this.wallets.insert(wallet);
    const events: IntegrationEvent<unknown>[] = [];
    if (openingEntry !== undefined) {
      const opening = WagerTransaction.opening({
        id: openingTransactionId,
        walletId,
        playerId: command.playerId,
        money: command.initialBalance,
        payloadHash: computePayloadHash({
          walletId,
          playerId: command.playerId,
          money: command.initialBalance.toJSON(),
        }),
        at: now,
        correlationId: command.correlationId,
      });
      opening.markProcessed(undefined, now, wallet.balance);
      await this.transactions.insert(opening);
      await this.ledger.insert(openingEntry);
      const context = eventContextFactory(this.ids, {
        correlationId: command.correlationId,
        causationId: undefined,
        occurredAt: now,
      });
      events.push(
        WagerTransactionProcessed.from(opening, context()),
        WalletBalanceChanged.from(wallet, openingEntry, context()),
      );
    }
    await this.outbox.record(events);
    return toWalletView(wallet);
  }
}
