import { Money } from '../../../../shared/domain/money';
import {
  toDate,
  toOptional,
  toOptionalDate,
} from '../../../../shared/infrastructure/database/sql-values';
import { WagerTransaction } from '../../domain/transaction/wager-transaction';
import type {
  FailureCode,
  LedgerDirection,
  WagerTransactionKind,
  WagerTransactionStatus,
} from '../../domain/transaction/wager-transaction-kind';
import { Wallet } from '../../domain/wallet/wallet';
import { WalletLedgerEntry } from '../../domain/wallet/wallet-ledger-entry';
import type { LedgerEntryRecord, WagerTransactionRecord, WalletRecord } from './wagering.schemas';

type Row<T> = { [K in keyof T]: T[K] extends Date | null ? T[K] | string : T[K] };

function money(amount: string, currency: string): Money {
  return Money.from({ amount, currency });
}

export function walletToDomain(row: Row<WalletRecord>): Wallet {
  return Wallet.rehydrate({
    id: row.id,
    playerId: row.playerId,
    currency: row.currency,
    balance: money(row.balance, row.currency),
    version: row.version,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  });
}

export function walletToRecord(wallet: Wallet): WalletRecord {
  return {
    id: wallet.id,
    playerId: wallet.playerId,
    currency: wallet.currency,
    balance: wallet.balance.amount,
    version: wallet.version,
    createdAt: wallet.createdAt,
    updatedAt: wallet.updatedAt,
  };
}

export function transactionToDomain(row: Row<WagerTransactionRecord>): WagerTransaction {
  const observed = toOptional(row.observedBalance);
  return WagerTransaction.rehydrate({
    id: row.id,
    providerId: row.providerId,
    externalTransactionId: row.externalTransactionId,
    idempotencyKey: row.idempotencyKey,
    payloadHash: row.payloadHash,
    walletId: row.walletId,
    playerId: row.playerId,
    roundId: row.roundId,
    gameId: row.gameId,
    kind: row.kind as WagerTransactionKind,
    money: money(row.amount, row.currency),
    referenceExternalTransactionId: toOptional(row.referenceExternalTransactionId),
    createdAt: toDate(row.createdAt),
    correlationId: toOptional(row.correlationId),
    status: row.status as WagerTransactionStatus,
    referenceTransactionId: toOptional(row.referenceTransactionId),
    failureCode: toOptional(row.failureCode) as FailureCode | undefined,
    observedBalance: observed === undefined ? undefined : money(observed, row.currency),
    processedAt: toOptionalDate(row.processedAt),
    attempts: row.attempts,
    nextAttemptAt: toOptionalDate(row.nextAttemptAt),
  });
}

export function transactionStateToRecord(
  transaction: WagerTransaction,
): Pick<
  WagerTransactionRecord,
  | 'status'
  | 'referenceTransactionId'
  | 'failureCode'
  | 'observedBalance'
  | 'attempts'
  | 'nextAttemptAt'
  | 'processedAt'
> {
  return {
    status: transaction.status,
    referenceTransactionId: transaction.referenceTransactionId ?? null,
    failureCode: transaction.failureCode ?? null,
    observedBalance: transaction.observedBalance?.amount ?? null,
    attempts: transaction.attempts,
    nextAttemptAt: transaction.nextAttemptAt ?? null,
    processedAt: transaction.processedAt ?? null,
  };
}

export function transactionToRecord(transaction: WagerTransaction): WagerTransactionRecord {
  return {
    id: transaction.id,
    providerId: transaction.providerId,
    externalTransactionId: transaction.externalTransactionId,
    idempotencyKey: transaction.idempotencyKey,
    payloadHash: transaction.payloadHash,
    walletId: transaction.walletId,
    playerId: transaction.playerId,
    roundId: transaction.roundId,
    gameId: transaction.gameId,
    kind: transaction.kind,
    amount: transaction.money.amount,
    currency: transaction.money.currency,
    referenceExternalTransactionId: transaction.referenceExternalTransactionId ?? null,
    correlationId: transaction.correlationId ?? null,
    createdAt: transaction.createdAt,
    ...transactionStateToRecord(transaction),
  };
}

export function ledgerEntryToDomain(row: Row<LedgerEntryRecord>): WalletLedgerEntry {
  return WalletLedgerEntry.rehydrate({
    id: row.id,
    walletId: row.walletId,
    transactionId: row.transactionId,
    walletVersion: row.walletVersion,
    direction: row.direction as LedgerDirection,
    money: money(row.amount, row.currency),
    balanceBefore: money(row.balanceBefore, row.currency),
    balanceAfter: money(row.balanceAfter, row.currency),
    createdAt: toDate(row.createdAt),
  });
}

export function ledgerEntryToRecord(entry: WalletLedgerEntry): LedgerEntryRecord {
  return {
    id: entry.id,
    walletId: entry.walletId,
    transactionId: entry.transactionId,
    walletVersion: entry.walletVersion,
    direction: entry.direction,
    amount: entry.money.amount,
    currency: entry.money.currency,
    balanceBefore: entry.balanceBefore.amount,
    balanceAfter: entry.balanceAfter.amount,
    createdAt: entry.createdAt,
  };
}
