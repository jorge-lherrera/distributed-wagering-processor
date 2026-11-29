import type { Money } from '../../../../shared/domain/money';
import type { ReferenceReversal } from '../../domain/transaction-settlement';
import type { WagerTransaction } from '../../domain/transaction/wager-transaction';
import type {
  FailureCode,
  WagerTransactionKind,
  WagerTransactionStatus,
} from '../../domain/transaction/wager-transaction-kind';
import type { Wallet } from '../../domain/wallet/wallet';
import type { WalletLedgerEntry } from '../../domain/wallet/wallet-ledger-entry';

export abstract class WalletRepository {
  abstract insert(wallet: Wallet): Promise<void>;
  abstract update(wallet: Wallet, expectedVersion: number): Promise<void>;
  abstract findById(id: string): Promise<Wallet | undefined>;
  abstract lockById(id: string): Promise<Wallet | undefined>;
}

export interface LedgerTotals {
  credits: Money;
  debits: Money;
  entries: number;
}

export abstract class WalletLedgerRepository {
  abstract insert(entry: WalletLedgerEntry): Promise<void>;
  abstract page(
    walletId: string,
    beforeVersion: number | undefined,
    limit: number,
  ): Promise<WalletLedgerEntry[]>;
  abstract totals(walletId: string, currency: string): Promise<LedgerTotals>;
}

export interface PendingReferenceClaim {
  transactionId: string;
  walletId: string;
}

export abstract class WagerTransactionRepository {
  abstract insert(transaction: WagerTransaction): Promise<void>;
  abstract update(transaction: WagerTransaction): Promise<void>;
  abstract findById(id: string): Promise<WagerTransaction | undefined>;
  abstract findByIdempotencyKey(
    providerId: string,
    idempotencyKey: string,
  ): Promise<WagerTransaction | undefined>;
  abstract findByExternalId(
    providerId: string,
    externalTransactionId: string,
  ): Promise<WagerTransaction | undefined>;
  abstract findReversalsOf(referenceTransactionId: string): Promise<ReferenceReversal[]>;
  abstract claimDuePendingReferences(
    now: Date,
    leaseUntil: Date,
    limit: number,
  ): Promise<PendingReferenceClaim[]>;
}

export type Channel = 'http' | 'sqs' | 'worker';

export interface SettlementReport {
  transactionId: string;
  walletId: string;
  providerId: string;
  kind: WagerTransactionKind;
  status: WagerTransactionStatus;
  failureCode: FailureCode | undefined;
  channel: Channel;
  correlationId: string | undefined;
  messageId: string | undefined;
  durationSeconds: number;
}

export interface ReplayReport {
  transactionId: string;
  walletId: string;
  providerId: string;
  status: WagerTransactionStatus;
  channel: Channel;
  correlationId: string;
  messageId: string | undefined;
}

export abstract class WageringTelemetry {
  abstract transactionSettled(report: SettlementReport): void;
  abstract idempotentReplay(report: ReplayReport): void;
  abstract duplicateDetected(layer: 'idempotency' | 'inbox'): void;
  abstract reconciliationDivergence(walletId: string, difference: string): void;
}
