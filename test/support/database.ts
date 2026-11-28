import { expect } from 'bun:test';
import { SQL } from 'bun';
import { testEnvironment } from './environment';

export function ownerSql(): SQL {
  return new SQL(testEnvironment.ownerDatabaseUrl, { max: 5 });
}

export function appSql(): SQL {
  return new SQL(testEnvironment.appDatabaseUrl, { max: 5 });
}

interface Divergence {
  id: string;
  balance: string;
  ledger_balance: string;
}

export async function ledgerDivergences(sql: SQL, walletIds?: string[]): Promise<Divergence[]> {
  const rows: Divergence[] = await sql.unsafe(
    `SELECT w.id, w.balance::text AS balance,
            COALESCE(SUM(CASE WHEN e.direction = 'CREDIT' THEN e.amount ELSE -e.amount END), 0)::numeric(19, 2)::text
              AS ledger_balance
     FROM wallets w
     LEFT JOIN wallet_ledger_entries e ON e.wallet_id = w.id
     ${walletIds === undefined ? '' : 'WHERE w.id = ANY($1::uuid[])'}
     GROUP BY w.id, w.balance
     HAVING w.balance <> COALESCE(SUM(CASE WHEN e.direction = 'CREDIT' THEN e.amount ELSE -e.amount END), 0)
         OR w.balance < 0`,
    walletIds === undefined ? [] : [walletIds],
  );
  return rows;
}

export async function assertLedgerInvariant(sql: SQL, walletIds?: string[]): Promise<void> {
  expect(await ledgerDivergences(sql, walletIds)).toEqual([]);
}

export async function walletBalance(sql: SQL, walletId: string): Promise<string> {
  const [row] = await sql`SELECT balance::text AS balance FROM wallets WHERE id = ${walletId}`;
  return (row as { balance: string }).balance;
}

export async function countLedgerEntries(
  sql: SQL,
  walletId: string,
  direction?: 'DEBIT' | 'CREDIT',
): Promise<number> {
  const [row] =
    direction === undefined
      ? await sql`SELECT COUNT(*)::int AS n FROM wallet_ledger_entries WHERE wallet_id = ${walletId}`
      : await sql`SELECT COUNT(*)::int AS n FROM wallet_ledger_entries
                  WHERE wallet_id = ${walletId} AND direction = ${direction}`;
  return (row as { n: number }).n;
}

export async function transactionsOf(
  sql: SQL,
  walletId: string,
): Promise<{ id: string; kind: string; status: string; failure_code: string | null }[]> {
  return sql`SELECT id, kind, status, failure_code FROM wager_transactions
             WHERE wallet_id = ${walletId} ORDER BY created_at, id`;
}

export async function outboxEventsOf(
  sql: SQL,
  aggregateId: string,
): Promise<{ id: string; event_type: string; published_at: Date | null }[]> {
  return sql`SELECT id, event_type, published_at FROM outbox_messages
             WHERE aggregate_id = ${aggregateId} ORDER BY position`;
}
