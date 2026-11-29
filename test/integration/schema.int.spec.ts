import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { SQL } from 'bun';
import { resolve } from 'node:path';
import { AppInstance } from '../support/app-instance';
import { newId, openWallet, submit, wager } from '../support/api';
import { appSql, assertLedgerInvariant, ownerSql } from '../support/database';
import { testEnvironment } from '../support/environment';
import { createTestQueues, sqsClient } from '../support/queues';

const ROOT = resolve(import.meta.dir, '..', '..');

let owner: SQL;
let application: SQL;
let app: AppInstance;
let wallet: { walletId: string; playerId: string };
let betId: string;

async function rejects(sql: SQL, statement: string, pattern: RegExp): Promise<void> {
  let failure: unknown;
  try {
    await sql.begin(async (tx) => {
      await tx.unsafe(statement);
    });
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(Error);
  expect((failure as Error).message).toMatch(pattern);
}

function runMigrator(command: string, databaseUrl: string): { code: number; output: string } {
  const result = Bun.spawnSync(['bun', 'src/scripts/migrate.ts', command], {
    cwd: ROOT,
    env: { ...process.env, MIGRATIONS_DATABASE_URL: databaseUrl },
  });
  return {
    code: result.exitCode,
    output: `${result.stdout.toString()}${result.stderr.toString()}`,
  };
}

function ledgerInsert(
  id: string,
  version: number,
  before: string,
  after: string,
  amount: string,
): string {
  return `INSERT INTO wallet_ledger_entries
         (id, wallet_id, transaction_id, wallet_version, direction, amount, currency, balance_before, balance_after, created_at)
       VALUES ('${id}', '${wallet.walletId}', '${betId}', ${version}, 'DEBIT', ${amount}, 'BRL', ${before}, ${after}, now())`;
}

function processedBet(id: string): string {
  return `INSERT INTO wager_transactions
         (id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id, player_id,
          round_id, game_id, kind, amount, currency, status, processed_at, created_at)
       VALUES ('${id}', 'p', '${id}', '${id}', 'h', '${wallet.walletId}', '${wallet.playerId}',
               'r', 'g', 'BET', 10, 'BRL', 'PROCESSED', now(), now())`;
}

function entryFor(transactionId: string, direction: string, currency: string): string {
  const after = direction === 'DEBIT' ? 80 : 100;
  return `INSERT INTO wallet_ledger_entries
         (id, wallet_id, transaction_id, wallet_version, direction, amount, currency, balance_before, balance_after, created_at)
       VALUES ('${newId()}', '${wallet.walletId}', '${transactionId}', 99, '${direction}', 10, '${currency}', 90, ${after}, now())`;
}

beforeAll(async () => {
  owner = ownerSql();
  application = appSql();
  const queues = await createTestQueues(sqsClient(), 'schema');
  app = await AppInstance.start({ name: 'schema', queues, workers: [] });
  wallet = await openWallet(app.baseUrl, '100.00');
  const bet = await submit(app.baseUrl, wager(wallet, 'BET', '10.00'));
  betId = String(bet.body['transactionId']);
});

afterAll(async () => {
  await assertLedgerInvariant(owner, [wallet.walletId]);
  await app.kill();
  await Promise.all([owner.close(), application.close()]);
});

describe('schema guarantees under direct SQL (owner role)', () => {
  test('balance cannot go negative', async () => {
    await rejects(
      owner,
      `UPDATE wallets SET balance = -1, version = version + 1 WHERE id = '${wallet.walletId}'`,
      /ck_wallets__balance_non_negative/,
    );
  });

  test('a balance change without its ledger entry fails at commit', async () => {
    await rejects(
      owner,
      `UPDATE wallets SET balance = balance + 1, version = version + 1 WHERE id = '${wallet.walletId}'`,
      /does not match its last ledger entry/,
    );
  });

  test('version must move with the balance', async () => {
    await rejects(
      owner,
      `UPDATE wallets SET version = version + 5 WHERE id = '${wallet.walletId}'`,
      /version changes only with the balance/,
    );
  });

  test('ledger entries cannot be updated, deleted or truncated', async () => {
    await rejects(
      owner,
      `UPDATE wallet_ledger_entries SET amount = 1 WHERE wallet_id = '${wallet.walletId}'`,
      /immutable/,
    );
    await rejects(
      owner,
      `DELETE FROM wallet_ledger_entries WHERE wallet_id = '${wallet.walletId}'`,
      /immutable/,
    );
    await rejects(owner, 'TRUNCATE wallet_ledger_entries CASCADE', /immutable/);
  });

  test('wallets and transactions cannot be deleted', async () => {
    await rejects(owner, `DELETE FROM wallets WHERE id = '${wallet.walletId}'`, /immutable/);
    await rejects(owner, `DELETE FROM wager_transactions WHERE id = '${betId}'`, /immutable/);
  });

  test('terminal transactions cannot change state and business columns are immutable', async () => {
    await rejects(
      owner,
      `UPDATE wager_transactions SET status = 'REJECTED', failure_code = 'X' WHERE id = '${betId}'`,
      /terminal/,
    );
    await rejects(
      owner,
      `UPDATE wager_transactions SET amount = 99 WHERE id = '${betId}'`,
      /immutable/,
    );
  });

  test('ledger arithmetic, positive amounts and one entry per transaction are enforced', async () => {
    await rejects(
      owner,
      ledgerInsert(newId(), 99, '90.00', '85.00', '10.00'),
      /ck_wallet_ledger_entries__arithmetic/,
    );
    await rejects(owner, ledgerInsert(newId(), 99, '90.00', '90.00', '0.00'), /amount_positive/);
    await rejects(
      owner,
      ledgerInsert(newId(), 99, '90.00', '80.00', '10.00'),
      /uq_wallet_ledger_entries__transaction_wallet/,
    );
  });

  test('idempotency keys and provider transaction ids are unique', async () => {
    await rejects(
      owner,
      `INSERT INTO wager_transactions
         (id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id, player_id,
          round_id, game_id, kind, amount, currency, status, created_at)
       SELECT '${newId()}', provider_id, external_transaction_id || '-x', idempotency_key, payload_hash, wallet_id,
              player_id, round_id, game_id, 'LOSS', 0, currency, 'PENDING', now()
       FROM wager_transactions WHERE id = '${betId}'`,
      /uq_wager_transactions__provider_idempotency_key/,
    );
  });

  test('a ledger entry uses the wallet currency and the direction its transaction implies', async () => {
    const usd = newId();
    await rejects(
      owner,
      `${processedBet(usd)}; ${entryFor(usd, 'DEBIT', 'USD')}`,
      /fk_wallet_ledger_entries__wallet_currency/,
    );
    const credit = newId();
    await rejects(
      owner,
      `${processedBet(credit)}; ${entryFor(credit, 'CREDIT', 'BRL')}`,
      /must be a DEBIT for a BET transaction/,
    );
  });

  test('a processed balance-moving transaction without its ledger entry fails at commit', async () => {
    await rejects(owner, processedBet(newId()), /has no ledger entry/);
  });

  test('the correlation id of a transaction is immutable', async () => {
    await rejects(
      owner,
      `UPDATE wager_transactions SET correlation_id = 'other' WHERE id = '${betId}'`,
      /immutable/,
    );
  });

  test('REFUND and ROLLBACK require a reference; a reference is reverted once per kind', async () => {
    await rejects(
      owner,
      `INSERT INTO wager_transactions
         (id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id, player_id,
          round_id, game_id, kind, amount, currency, status, created_at)
       VALUES ('${newId()}', 'p', '${newId()}', '${newId()}', 'h', '${wallet.walletId}', '${wallet.playerId}',
               'r', 'g', 'REFUND', 10, 'BRL', 'PENDING', now())`,
      /ck_wager_transactions__reference_required/,
    );
    const refund = (id: string) =>
      `INSERT INTO wager_transactions
         (id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id, player_id,
          round_id, game_id, kind, amount, currency, status, reference_external_transaction_id,
          reference_transaction_id, processed_at, created_at)
       VALUES ('${id}', 'p', '${id}', '${id}', 'h', '${wallet.walletId}', '${wallet.playerId}',
               'r', 'g', 'REFUND', 10, 'BRL', 'PROCESSED', 'ref', '${betId}', now(), now())`;
    await rejects(
      owner,
      `${refund(newId())}; ${refund(newId())}`,
      /uq_wager_transactions__single_reversal/,
    );
  });
});

describe('application role privileges', () => {
  test('the application role cannot update ledger rows or wallet identity', async () => {
    await rejects(
      application,
      `UPDATE wallet_ledger_entries SET created_at = now() WHERE wallet_id = '${wallet.walletId}'`,
      /permission denied/,
    );
    await rejects(
      application,
      `UPDATE wallets SET player_id = '${newId()}' WHERE id = '${wallet.walletId}'`,
      /permission denied/,
    );
    await rejects(application, `DELETE FROM outbox_messages`, /permission denied/);
    await rejects(application, `DELETE FROM message_delivery_failures`, /permission denied/);
    await rejects(
      application,
      `UPDATE wager_transactions SET correlation_id = 'other' WHERE id = '${betId}'`,
      /permission denied/,
    );
  });
});

describe('migrations', () => {
  test('are reversible: up, down, up on a scratch database', async () => {
    const database = `wagering_migrations_${Date.now()}`;
    await owner.unsafe(`CREATE DATABASE ${database}`);
    const url = new URL(testEnvironment.ownerDatabaseUrl);
    url.pathname = `/${database}`;
    const scratch = new SQL(url.toString(), { max: 1 });
    try {
      const tables = async () =>
        (
          (await scratch`SELECT table_name FROM information_schema.tables
                         WHERE table_schema = 'public' AND table_name <> 'mikro_orm_migrations'
                         ORDER BY table_name`) as { table_name: string }[]
        ).map((row) => row.table_name);
      expect(runMigrator('up', url.toString()).code).toBe(0);
      expect(await tables()).toEqual([
        'inbox_messages',
        'message_delivery_failures',
        'outbox_messages',
        'wager_transactions',
        'wallet_ledger_entries',
        'wallets',
      ]);
      expect(runMigrator('down', url.toString()).code).toBe(0);
      expect(await tables()).toHaveLength(5);
      expect(runMigrator('down', url.toString()).code).toBe(0);
      expect(runMigrator('down', url.toString()).code).toBe(0);
      expect(await tables()).toEqual([]);
      expect(runMigrator('up', url.toString()).code).toBe(0);
      expect(await tables()).toHaveLength(6);
      expect(JSON.parse(runMigrator('pending', url.toString()).output)).toEqual([]);
    } finally {
      await scratch.close();
      await owner.unsafe(`DROP DATABASE ${database} WITH (FORCE)`);
    }
  }, 60_000);
});
