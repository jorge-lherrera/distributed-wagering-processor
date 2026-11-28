import type { EventContext } from '../../../shared/domain/integration-event';
import type { EventOutbox } from '../../messaging/application/messaging.ports';
import type { SettlementOutcome } from '../domain/transaction-settlement';
import type { WagerTransaction } from '../domain/transaction/wager-transaction';
import { WagerTransactionStatus } from '../domain/transaction/wager-transaction-kind';
import type { Wallet } from '../domain/wallet/wallet';
import type {
  WageringTelemetry,
  WalletLedgerRepository,
  WalletRepository,
} from './ports/wagering.ports';
import { settlementEvents } from './settlement-events';

export interface SettlementRecorderPorts {
  wallets: WalletRepository;
  ledger: WalletLedgerRepository;
  outbox: EventOutbox;
  telemetry: WageringTelemetry;
}

export interface SettledTransaction {
  transaction: WagerTransaction;
  wallet: Wallet;
  previousVersion: number;
  outcome: SettlementOutcome;
  context: () => EventContext;
  announcePending: boolean;
}

export class SettlementRecorder {
  constructor(private readonly ports: SettlementRecorderPorts) {}

  async record(settled: SettledTransaction): Promise<void> {
    const { transaction, wallet, outcome } = settled;
    if (outcome.status === WagerTransactionStatus.Processed && outcome.entry !== undefined) {
      await this.ports.ledger.insert(outcome.entry);
    }
    await this.ports.outbox.record(
      settlementEvents(transaction, wallet, outcome, settled.context, {
        announcePending: settled.announcePending,
      }),
    );
    if (wallet.version !== settled.previousVersion) {
      await this.ports.wallets.update(wallet, settled.previousVersion);
    }
    if (outcome.status === WagerTransactionStatus.Rejected) {
      this.ports.telemetry.transactionRejected(transaction.id, wallet.id, outcome.failureCode);
    }
  }
}
