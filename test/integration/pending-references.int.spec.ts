import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { SQSClient } from '@aws-sdk/client-sqs';
import type { SQL } from 'bun';
import { type AppInstance, startInstances, stopAll } from '../support/app-instance';
import { eventually, newId, openWallet, request, submit, wager } from '../support/api';
import {
  assertLedgerInvariant,
  outboxEventsOf,
  ownerSql,
  walletBalance,
} from '../support/database';
import { wagerMessage } from '../support/messages';
import { createTestQueues, sendCommand, sqsClient, type TestQueues } from '../support/queues';

let instances: AppInstance[];
let sql: SQL;
let sqs: SQSClient;
let queues: TestQueues;
const touched: string[] = [];
const TTL_MS = 6_000;

function base(index = 0): string {
  return (instances[index % instances.length] as AppInstance).baseUrl;
}

async function wallet(amount: string): Promise<{ walletId: string; playerId: string }> {
  const created = await openWallet(base(), amount);
  touched.push(created.walletId);
  return created;
}

async function statusOf(transactionId: string): Promise<Record<string, unknown>> {
  return (await request(base(), 'GET', `/wagering/transactions/${transactionId}`)).body;
}

beforeAll(async () => {
  sql = ownerSql();
  sqs = sqsClient();
  queues = await createTestQueues(sqs, 'pending');
  instances = await startInstances(3, {
    prefix: 'pending',
    queues,
    workers: ['consumer', 'pending-references'],
    env: {
      PENDING_REFERENCE_TTL_MS: String(TTL_MS),
      PENDING_REFERENCE_BASE_DELAY_MS: '200',
      PENDING_REFERENCE_MAX_DELAY_MS: '1000',
      PENDING_REFERENCE_POLL_INTERVAL_MS: '100',
    },
  });
});

afterAll(async () => {
  await assertLedgerInvariant(sql, touched);
  await stopAll(instances);
  await sql.close();
});

describe('out-of-order references', () => {
  test('REQ-13-C7: ROLLBACK before its BET is applied once the BET arrives', async () => {
    const w = await wallet('100.00');
    const bet = wager(w, 'BET', '30.00');
    const rollback = await submit(
      base(1),
      wager(w, 'ROLLBACK', '30.00', { referenceExternalTransactionId: bet.externalTransactionId }),
    );
    expect(rollback.status).toBe(202);
    expect(rollback.body['status']).toBe('PENDING_REFERENCE');
    expect((await submit(base(2), bet)).status).toBe(201);
    const resolved = await eventually(
      () => statusOf(String(rollback.body['transactionId'])),
      (body) => body['status'] === 'PROCESSED',
    );
    expect(resolved['referenceTransactionId']).toEqual(expect.any(String));
    expect(await walletBalance(sql, w.walletId)).toBe('100.00');
    const events = (await outboxEventsOf(sql, w.walletId)).map((event) => event.event_type);
    expect(events).toContain('WagerTransactionPendingReference');
  });

  test('while waiting, a replay returns the balance seen on arrival; the final events keep the request correlation id', async () => {
    const w = await wallet('100.00');
    const correlationId = `corr-${newId()}`;
    const bet = wager(w, 'BET', '10.00');
    const rollback = wager(w, 'ROLLBACK', '10.00', {
      referenceExternalTransactionId: bet.externalTransactionId,
    });
    const key = `${rollback.providerId}:${rollback.externalTransactionId}`;
    const first = await request(base(0), 'POST', '/wagering/transactions', rollback, {
      'Idempotency-Key': key,
      'X-Correlation-Id': correlationId,
    });
    expect(first.body).toMatchObject({
      status: 'PENDING_REFERENCE',
      balance: { amount: '100.00' },
    });
    const transactionId = String(first.body['transactionId']);
    expect((await submit(base(1), wager(w, 'WIN', '40.00'))).status).toBe(201);
    await eventually(
      () => statusOf(transactionId),
      (body) => Number(body['attempts']) >= 1,
    );
    const replay = await submit(base(2), rollback, key);
    expect(replay.body).toMatchObject({
      status: 'PENDING_REFERENCE',
      idempotentReplay: true,
      balance: { amount: '100.00' },
    });
    expect((await submit(base(0), bet)).status).toBe(201);
    await eventually(
      () => statusOf(transactionId),
      (body) => body['status'] === 'PROCESSED',
    );
    const correlations: { event_type: string; correlation_id: string }[] = await sql`
      SELECT event_type, payload->>'correlationId' AS correlation_id
      FROM outbox_messages
      WHERE payload->'data'->>'transactionId' = ${transactionId}
      ORDER BY position`;
    expect(correlations.map((row) => row.event_type)).toEqual([
      'WagerTransactionPendingReference',
      'WagerTransactionProcessed',
      'WalletBalanceChanged',
    ]);
    expect(correlations.every((row) => row.correlation_id === correlationId)).toBe(true);
  });

  test('REFUND delivered by SQS before its BET converges to the same final state', async () => {
    const w = await wallet('100.00');
    const bet = wager(w, 'BET', '15.00');
    const refund = wager(w, 'REFUND', '15.00', {
      referenceExternalTransactionId: bet.externalTransactionId,
    });
    await sendCommand(sqs, queues.urls.commands, wagerMessage(refund), w.walletId);
    await eventually(
      () =>
        request(
          base(),
          'GET',
          `/providers/provider-a/wagering/transactions/${refund.externalTransactionId}`,
        ),
      (response) => response.body['status'] === 'PENDING_REFERENCE',
    );
    await sendCommand(sqs, queues.urls.commands, wagerMessage(bet), w.walletId);
    await eventually(
      () =>
        request(
          base(),
          'GET',
          `/providers/provider-a/wagering/transactions/${refund.externalTransactionId}`,
        ),
      (response) => response.body['status'] === 'PROCESSED',
    );
    expect(await walletBalance(sql, w.walletId)).toBe('100.00');
  });

  test('a reference that never arrives is rejected with REFERENCE_NOT_FOUND after the TTL', async () => {
    const w = await wallet('100.00');
    const response = await submit(
      base(),
      wager(w, 'REFUND', '10.00', { referenceExternalTransactionId: `ghost-${newId()}` }),
    );
    const transactionId = String(response.body['transactionId']);
    const final = await eventually(
      () => statusOf(transactionId),
      (body) => body['status'] === 'REJECTED',
      TTL_MS + 10_000,
    );
    expect(final['failureCode']).toBe('REFERENCE_NOT_FOUND');
    const events = (await outboxEventsOf(sql, w.walletId)).map((event) => event.event_type);
    expect(events).toContain('WagerTransactionRejected');
    const replay = await submit(
      base(1),
      wager(w, 'REFUND', '10.00', {
        referenceExternalTransactionId: String(final['referenceExternalTransactionId']),
        externalTransactionId: String(final['externalTransactionId']),
      }),
    );
    expect(replay.status).toBe(422);
    expect(replay.body).toMatchObject({
      failureCode: 'REFERENCE_NOT_FOUND',
      idempotentReplay: true,
    });
  }, 30_000);

  test('many pending reversals resolved by three concurrent workers exactly once', async () => {
    const wallets = await Promise.all(Array.from({ length: 10 }, () => wallet('50.00')));
    const bets = wallets.map((w) => wager(w, 'BET', '20.00'));
    const rollbacks = await Promise.all(
      wallets.map((w, index) =>
        submit(
          base(index),
          wager(w, 'ROLLBACK', '20.00', {
            referenceExternalTransactionId: (bets[index] as { externalTransactionId: string })
              .externalTransactionId,
          }),
        ),
      ),
    );
    expect(rollbacks.every((response) => response.status === 202)).toBe(true);
    await Promise.all(bets.map((bet, index) => submit(base(index + 1), bet)));
    await Promise.all(
      rollbacks.map((response) =>
        eventually(
          () => statusOf(String(response.body['transactionId'])),
          (body) => body['status'] === 'PROCESSED',
        ),
      ),
    );
    const balances = await Promise.all(wallets.map((w) => walletBalance(sql, w.walletId)));
    expect(balances.every((balance) => balance === '50.00')).toBe(true);
    const ledgers = await Promise.all(
      wallets.map((w) =>
        request<{ entries: unknown[] }>(base(), 'GET', `/wallets/${w.walletId}/ledger`),
      ),
    );
    expect(ledgers.every((ledger) => ledger.body.entries.length === 3)).toBe(true);
  });
});
