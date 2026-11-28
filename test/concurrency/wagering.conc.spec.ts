import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { SQL } from 'bun';
import { type AppInstance, startInstances, stopAll } from '../support/app-instance';
import { brl, openWallet, submit, wager } from '../support/api';
import {
  assertLedgerInvariant,
  countLedgerEntries,
  ownerSql,
  transactionsOf,
  walletBalance,
} from '../support/database';
import { createTestQueues, sqsClient } from '../support/queues';

let instances: AppInstance[];
let sql: SQL;
const touched: string[] = [];

function instance(index: number): AppInstance {
  const selected = instances[index % instances.length];
  if (selected === undefined) {
    throw new Error('no instance');
  }
  return selected;
}

async function wallet(amount: string): Promise<{ walletId: string; playerId: string }> {
  const created = await openWallet(instance(0).baseUrl, amount);
  touched.push(created.walletId);
  return created;
}

function replayOnEveryInstance(bet: ReturnType<typeof wager>): ReturnType<typeof submit>[] {
  return [0, 1, 2].map((index) => submit(instance(index).baseUrl, bet));
}

async function raceTwoBetsOnOneHundred(round: number): Promise<void> {
  const w = await wallet('100.00');
  const bets = [wager(w, 'BET', '80.00'), wager(w, 'BET', '80.00')];
  const responses = await Promise.all(
    bets.map((bet, index) => submit(instance(round + index).baseUrl, bet)),
  );
  const statuses = responses.map((response) => String(response.body['status'])).toSorted();
  expect(statuses).toEqual(['PROCESSED', 'REJECTED']);
  expect(responses.find((r) => r.body['status'] === 'REJECTED')?.body['failureCode']).toBe(
    'INSUFFICIENT_FUNDS',
  );
  expect(await walletBalance(sql, w.walletId)).toBe('20.00');
  expect(await countLedgerEntries(sql, w.walletId, 'DEBIT')).toBe(1);
  const retries = await Promise.all(bets.flatMap(replayOnEveryInstance));
  expect(retries.every((retry) => retry.body['idempotentReplay'] === true)).toBe(true);
  expect(await countLedgerEntries(sql, w.walletId, 'DEBIT')).toBe(1);
  expect(await walletBalance(sql, w.walletId)).toBe('20.00');
}

beforeAll(async () => {
  sql = ownerSql();
  const queues = await createTestQueues(sqsClient(), 'conc');
  instances = await startInstances(3, { prefix: 'conc', queues, workers: [] });
});

afterAll(async () => {
  await assertLedgerInvariant(sql, touched);
  await stopAll(instances);
  await sql.close();
});

describe('concurrency across three instances', () => {
  test('REQ-13-C1: the same BET sent 50 times in parallel debits exactly once', async () => {
    const w = await wallet('1000.00');
    const bet = wager(w, 'BET', '25.00');
    const responses = await Promise.all(
      Array.from({ length: 50 }, (_, index) => submit(instance(index).baseUrl, bet)),
    );
    expect(responses.every((response) => response.status === 201)).toBe(true);
    expect(new Set(responses.map((response) => response.body['transactionId'])).size).toBe(1);
    expect(
      responses.filter((response) => response.body['idempotentReplay'] === false),
    ).toHaveLength(1);
    expect(
      responses.every(
        (response) => (response.body['balance'] as { amount: string }).amount === '975.00',
      ),
    ).toBe(true);
    expect(await countLedgerEntries(sql, w.walletId, 'DEBIT')).toBe(1);
    expect(await walletBalance(sql, w.walletId)).toBe('975.00');
  });

  test('REQ-8-01: two concurrent 80.00 bets on 100.00 — one processed, one rejected, 20.00 left', async () => {
    for (let round = 0; round < 10; round += 1) {
      await raceTwoBetsOnOneHundred(round);
    }
  });

  test('REQ-13-C3: distinct wallets are processed in parallel without interference', async () => {
    const wallets = await Promise.all(Array.from({ length: 20 }, () => wallet('100.00')));
    const responses = await Promise.all(
      wallets.flatMap((w, walletIndex) =>
        Array.from({ length: 5 }, (_, index) =>
          submit(instance(walletIndex + index).baseUrl, wager(w, 'BET', '10.00')),
        ),
      ),
    );
    expect(responses.every((response) => response.status === 201)).toBe(true);
    const balances = await Promise.all(wallets.map((w) => walletBalance(sql, w.walletId)));
    expect(balances.every((balance) => balance === '50.00')).toBe(true);
  });

  test('REQ-13-C4: hot wallet hammered from three instances never goes negative', async () => {
    const w = await wallet('500.00');
    const operations = Array.from({ length: 120 }, (_, index) => {
      const kind = index % 4 === 0 ? 'WIN' : 'BET';
      const amount = kind === 'WIN' ? '7.00' : '13.00';
      return submit(instance(index).baseUrl, wager(w, kind, amount));
    });
    const responses = await Promise.all(operations);
    expect(responses.every((response) => [201, 422].includes(response.status))).toBe(true);
    const rows = await transactionsOf(sql, w.walletId);
    const processed = rows.filter((row) => row.status === 'PROCESSED' && row.kind !== 'OPENING');
    const wins = processed.filter((row) => row.kind === 'WIN').length;
    const bets = processed.filter((row) => row.kind === 'BET').length;
    const rejected = rows.filter((row) => row.status === 'REJECTED');
    expect(rejected.every((row) => row.failure_code === 'INSUFFICIENT_FUNDS')).toBe(true);
    expect(processed.length + rejected.length).toBe(120);
    expect(await walletBalance(sql, w.walletId)).toBe(
      ((50_000 + wins * 700 - bets * 1300) / 100).toFixed(2),
    );
    expect(Number(await walletBalance(sql, w.walletId))).toBeGreaterThanOrEqual(0);
    expect(await countLedgerEntries(sql, w.walletId)).toBe(processed.length + 1);
    const reconciliation = await fetch(
      `${instance(2).baseUrl}/wallets/${w.walletId}/reconciliation`,
      {
        method: 'POST',
      },
    );
    expect(((await reconciliation.json()) as { consistent: boolean }).consistent).toBe(true);
  });

  test('concurrent wallet creation for the same player yields exactly one wallet', async () => {
    const playerId = Bun.randomUUIDv7();
    const responses = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        fetch(`${instance(index).baseUrl}/wallets`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ playerId, initialBalance: brl('10.00') }),
        }),
      ),
    );
    const statuses = responses.map((response) => response.status).toSorted((a, b) => a - b);
    expect(statuses.filter((status) => status === 201)).toHaveLength(1);
    expect(statuses.filter((status) => status === 409)).toHaveLength(9);
    const created = await responses.find((response) => response.status === 201)?.json();
    touched.push((created as { id: string }).id);
  });
});
