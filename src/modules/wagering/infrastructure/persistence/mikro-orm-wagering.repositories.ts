import { LockMode } from '@mikro-orm/core';
import { EntityManager } from '@mikro-orm/postgresql';
import { Injectable } from '@nestjs/common';
import { InvariantViolationError } from '../../../../shared/domain/domain-error';
import { Money } from '../../../../shared/domain/money';
import type { LedgerTotals, PendingReferenceClaim } from '../../application/ports/wagering.ports';
import {
  WagerTransactionRepository,
  WalletLedgerRepository,
  WalletRepository,
} from '../../application/ports/wagering.ports';
import type { ReferenceReversal } from '../../domain/transaction-settlement';
import type { WagerTransaction } from '../../domain/transaction/wager-transaction';
import type { WagerTransactionKind } from '../../domain/transaction/wager-transaction-kind';
import type { Wallet } from '../../domain/wallet/wallet';
import type { WalletLedgerEntry } from '../../domain/wallet/wallet-ledger-entry';
import {
  ledgerEntryToDomain,
  ledgerEntryToRecord,
  transactionStateToRecord,
  transactionToDomain,
  transactionToRecord,
  walletToDomain,
  walletToRecord,
} from './wagering.mappers';
import { LedgerEntrySchema, WagerTransactionSchema, WalletSchema } from './wagering.schemas';

@Injectable()
export class MikroOrmWalletRepository extends WalletRepository {
  constructor(private readonly em: EntityManager) {
    super();
  }

  async insert(wallet: Wallet): Promise<void> {
    await this.em.insert(WalletSchema, walletToRecord(wallet));
  }

  async update(wallet: Wallet, expectedVersion: number): Promise<void> {
    const affected = await this.em.nativeUpdate(
      WalletSchema,
      { id: wallet.id, version: expectedVersion },
      { balance: wallet.balance.amount, version: wallet.version, updatedAt: wallet.updatedAt },
    );
    if (affected !== 1) {
      throw new InvariantViolationError(
        `Wallet ${wallet.id} changed concurrently (expected version ${expectedVersion})`,
      );
    }
  }

  async findById(id: string): Promise<Wallet | undefined> {
    const row = await this.em.findOne(WalletSchema, { id }, { disableIdentityMap: true });
    return row === null ? undefined : walletToDomain(row);
  }

  async lockById(id: string): Promise<Wallet | undefined> {
    const row = await this.em.findOne(
      WalletSchema,
      { id },
      { lockMode: LockMode.PESSIMISTIC_WRITE, disableIdentityMap: true },
    );
    return row === null ? undefined : walletToDomain(row);
  }
}

@Injectable()
export class MikroOrmWalletLedgerRepository extends WalletLedgerRepository {
  constructor(private readonly em: EntityManager) {
    super();
  }

  async insert(entry: WalletLedgerEntry): Promise<void> {
    await this.em.insert(LedgerEntrySchema, ledgerEntryToRecord(entry));
  }

  async page(
    walletId: string,
    beforeVersion: number | undefined,
    limit: number,
  ): Promise<WalletLedgerEntry[]> {
    const rows = await this.em.find(
      LedgerEntrySchema,
      beforeVersion === undefined
        ? { walletId }
        : { walletId, walletVersion: { $lt: beforeVersion } },
      { orderBy: { walletVersion: 'desc' }, limit, disableIdentityMap: true },
    );
    return rows.map(ledgerEntryToDomain);
  }

  async totals(walletId: string, currency: string): Promise<LedgerTotals> {
    const [row] = await this.em.execute<{ credits: string; debits: string; entries: string }[]>(
      `SELECT
         COALESCE(SUM(amount) FILTER (WHERE direction = 'CREDIT'), 0)::numeric(19, 2)::text AS credits,
         COALESCE(SUM(amount) FILTER (WHERE direction = 'DEBIT'), 0)::numeric(19, 2)::text AS debits,
         COUNT(*)::text AS entries
       FROM wallet_ledger_entries
       WHERE wallet_id = ?`,
      [walletId],
    );
    return {
      credits: Money.from({ amount: row?.credits ?? '0.00', currency }),
      debits: Money.from({ amount: row?.debits ?? '0.00', currency }),
      entries: Number(row?.entries ?? 0),
    };
  }
}

@Injectable()
export class MikroOrmWagerTransactionRepository extends WagerTransactionRepository {
  constructor(private readonly em: EntityManager) {
    super();
  }

  async insert(transaction: WagerTransaction): Promise<void> {
    await this.em.insert(WagerTransactionSchema, transactionToRecord(transaction));
  }

  async update(transaction: WagerTransaction): Promise<void> {
    await this.em.nativeUpdate(
      WagerTransactionSchema,
      { id: transaction.id },
      transactionStateToRecord(transaction),
    );
  }

  async findById(id: string): Promise<WagerTransaction | undefined> {
    return this.findOne({ id });
  }

  async findByIdempotencyKey(
    providerId: string,
    idempotencyKey: string,
  ): Promise<WagerTransaction | undefined> {
    return this.findOne({ providerId, idempotencyKey });
  }

  async findByExternalId(
    providerId: string,
    externalTransactionId: string,
  ): Promise<WagerTransaction | undefined> {
    return this.findOne({ providerId, externalTransactionId });
  }

  async findReversalsOf(referenceTransactionId: string): Promise<ReferenceReversal[]> {
    const rows = await this.em.execute<{ kind: string; still_effective: boolean }[]>(
      `SELECT r.kind,
              NOT EXISTS (
                SELECT 1 FROM wager_transactions rr
                WHERE rr.reference_transaction_id = r.id
                  AND rr.kind = 'ROLLBACK'
                  AND rr.status = 'PROCESSED'
              ) AS still_effective
       FROM wager_transactions r
       WHERE r.reference_transaction_id = ?
         AND r.kind IN ('REFUND', 'ROLLBACK')
         AND r.status = 'PROCESSED'`,
      [referenceTransactionId],
    );
    return rows.map((row) => ({
      kind: row.kind as WagerTransactionKind,
      stillEffective: row.still_effective,
    }));
  }

  async claimDuePendingReferences(
    now: Date,
    leaseUntil: Date,
    limit: number,
  ): Promise<PendingReferenceClaim[]> {
    const rows = await this.em.execute<{ id: string; wallet_id: string }[]>(
      `UPDATE wager_transactions t
       SET next_attempt_at = ?
       FROM (
         SELECT id FROM wager_transactions
         WHERE status = 'PENDING_REFERENCE' AND next_attempt_at <= ?
         ORDER BY next_attempt_at
         LIMIT ?
         FOR UPDATE SKIP LOCKED
       ) due
       WHERE t.id = due.id
       RETURNING t.id, t.wallet_id`,
      [leaseUntil, now, limit],
    );
    return rows.map((row) => ({ transactionId: row.id, walletId: row.wallet_id }));
  }

  private async findOne(
    where: Partial<
      Record<'id' | 'idempotencyKey' | 'providerId' | 'externalTransactionId', string>
    >,
  ): Promise<WagerTransaction | undefined> {
    const row = await this.em.findOne(WagerTransactionSchema, where, { disableIdentityMap: true });
    return row === null ? undefined : transactionToDomain(row);
  }
}
