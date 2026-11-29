import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { SQSClient } from '@aws-sdk/client-sqs';
import type { SQL } from 'bun';
import { AppInstance } from '../support/app-instance';
import { eventually, newId, openWallet, request, submit, wager } from '../support/api';
import {
  assertLedgerInvariant,
  countLedgerEntries,
  ownerSql,
  transactionsOf,
  walletBalance,
} from '../support/database';
import { metricValue, wagerMessage } from '../support/messages';
import {
  createTestQueues,
  drainQueue,
  sendCommand,
  sqsClient,
  type TestQueues,
} from '../support/queues';

let consumer: AppInstance;
let api: AppInstance;
let sqs: SQSClient;
let sql: SQL;
let queues: TestQueues;
const touched: string[] = [];

async function wallet(amount: string): Promise<{ walletId: string; playerId: string }> {
  const created = await openWallet(api.baseUrl, amount);
  touched.push(created.walletId);
  return created;
}

async function deliveryFailures(messageId: string): Promise<number> {
  const [row] = (await sql`SELECT failures FROM message_delivery_failures
                           WHERE message_id = ${messageId}`) as { failures: number }[];
  return row?.failures ?? 0;
}

async function processedCount(walletId: string, kind = 'BET'): Promise<number> {
  const rows = await transactionsOf(sql, walletId);
  return rows.filter((row) => row.kind === kind && row.status !== 'PENDING').length;
}

beforeAll(async () => {
  sql = ownerSql();
  sqs = sqsClient();
  queues = await createTestQueues(sqs, 'consumer');
  api = await AppInstance.start({ name: 'sqs-api', queues, workers: [] });
  consumer = await AppInstance.start({
    name: 'sqs-consumer',
    queues,
    workers: ['consumer'],
    env: {
      SQS_MAX_ATTEMPTS: '3',
      SQS_VISIBILITY_TIMEOUT_SECONDS: '5',
      DATABASE_LOCK_TIMEOUT_MS: '300',
    },
  });
});

afterAll(async () => {
  await assertLedgerInvariant(sql, touched);
  await Promise.all([consumer.kill(), api.kill()]);
  await sql.close();
});

describe('SQS consumer', () => {
  test('processes a message through the same use case as HTTP and acks after commit', async () => {
    const w = await wallet('100.00');
    const body = wager(w, 'BET', '30.00');
    await sendCommand(sqs, queues.urls.commands, wagerMessage(body), w.walletId);
    await eventually(
      () => walletBalance(sql, w.walletId),
      (balance) => balance === '70.00',
    );
    const viaHttp = await submit(api.baseUrl, body);
    expect(viaHttp.status).toBe(201);
    expect(viaHttp.body['idempotentReplay']).toBe(true);
    expect(await countLedgerEntries(sql, w.walletId, 'DEBIT')).toBe(1);
  });

  test('a redelivered message (same messageId) is deduplicated by the persistent inbox', async () => {
    const w = await wallet('100.00');
    const message = wagerMessage(wager(w, 'BET', '10.00'));
    const before = await metricValue(
      consumer.baseUrl,
      'wagering_duplicates_total',
      'layer="inbox"',
    );
    await sendCommand(sqs, queues.urls.commands, message, w.walletId, 'dedup-a');
    await sendCommand(sqs, queues.urls.commands, message, w.walletId, 'dedup-b');
    await eventually(
      () => metricValue(consumer.baseUrl, 'wagering_duplicates_total', 'layer="inbox"'),
      (value) => value >= before + 1,
    );
    expect(await walletBalance(sql, w.walletId)).toBe('90.00');
    expect(await countLedgerEntries(sql, w.walletId, 'DEBIT')).toBe(1);
  });

  test('two messages for the same operation (different messageId) apply it once', async () => {
    const w = await wallet('100.00');
    const body = wager(w, 'BET', '10.00');
    const replaysBefore = await metricValue(
      consumer.baseUrl,
      'wagering_duplicates_total',
      'layer="idempotency"',
    );
    await sendCommand(sqs, queues.urls.commands, wagerMessage(body), w.walletId);
    await sendCommand(sqs, queues.urls.commands, wagerMessage(body), w.walletId);
    await eventually(
      () => metricValue(consumer.baseUrl, 'wagering_duplicates_total', 'layer="idempotency"'),
      (value) => value >= replaysBefore + 1,
    );
    expect(await processedCount(w.walletId)).toBe(1);
    expect(await walletBalance(sql, w.walletId)).toBe('90.00');
  });

  test('business rejections are acked, not retried', async () => {
    const w = await wallet('5.00');
    await sendCommand(
      sqs,
      queues.urls.commands,
      wagerMessage(wager(w, 'BET', '50.00')),
      w.walletId,
    );
    const rows = await eventually(
      () => transactionsOf(sql, w.walletId),
      (list) => list.some((row) => row.status === 'REJECTED'),
    );
    expect(rows.find((row) => row.kind === 'BET')?.failure_code).toBe('INSUFFICIENT_FUNDS');
    const dlq = await drainQueue(sqs, queues.urls.dlq, { idleRounds: 1 });
    expect(dlq.filter((message) => message.Body?.includes(w.walletId))).toHaveLength(0);
  });

  test('permanent errors go straight to the DLQ: malformed JSON, invalid contract, unknown wallet, payload conflict', async () => {
    const w = await wallet('100.00');
    const reused = wagerMessage(wager(w, 'BET', '1.00'));
    await sendCommand(sqs, queues.urls.commands, reused, w.walletId);
    await eventually(
      () => walletBalance(sql, w.walletId),
      (balance) => balance === '99.00',
    );
    const conflicting = {
      ...reused,
      data: { ...reused.data, money: { amount: '2.00', currency: 'BRL' } },
    };
    await sendCommand(sqs, queues.urls.commands, conflicting, w.walletId);
    await sendCommand(sqs, queues.urls.commands, '{not json', 'poison');
    await sendCommand(
      sqs,
      queues.urls.commands,
      { ...reused, messageId: newId(), type: 'Unknown' },
      'poison',
    );
    await sendCommand(
      sqs,
      queues.urls.commands,
      wagerMessage(wager({ walletId: newId(), playerId: newId() }, 'BET', '1.00')),
      'poison',
    );
    const dead = await drainQueue(sqs, queues.urls.dlq, {
      until: (messages) => messages.length >= 4,
    });
    const reasons = dead
      .map((message) => message.MessageAttributes?.['deadLetterReason']?.StringValue)
      .toSorted((left, right) => String(left).localeCompare(String(right)));
    expect(reasons).toEqual([
      'inbox_payload_conflict',
      'invalid-json',
      'invalid-payload',
      'wallet_not_found',
    ]);
    expect(await walletBalance(sql, w.walletId)).toBe('99.00');
    expect(
      await metricValue(consumer.baseUrl, 'wagering_dlq_messages_total', 'reason="invalid-json"'),
    ).toBe(1);
  });

  test('transient failures are retried with backoff and succeed once the dependency recovers', async () => {
    const w = await wallet('100.00');
    const reserved = await sql.reserve();
    await reserved`BEGIN`;
    await reserved`SELECT id FROM wallets WHERE id = ${w.walletId} FOR UPDATE`;
    await sendCommand(
      sqs,
      queues.urls.commands,
      wagerMessage(wager(w, 'BET', '10.00')),
      w.walletId,
    );
    await eventually(
      () => metricValue(consumer.baseUrl, 'wagering_retries_total', 'operation="sqs-message"'),
      (value) => value >= 1,
    );
    await reserved`ROLLBACK`;
    await reserved.release();
    await eventually(
      () => walletBalance(sql, w.walletId),
      (balance) => balance === '90.00',
      30_000,
    );
    expect(
      await metricValue(consumer.baseUrl, 'wagering_lock_conflicts_total', 'sqlstate="55P03"'),
    ).toBeGreaterThan(0);
  });

  test('a message that keeps failing transiently goes to the DLQ after the attempt limit', async () => {
    const w = await wallet('100.00');
    const reserved = await sql.reserve();
    await reserved`BEGIN`;
    await reserved`SELECT id FROM wallets WHERE id = ${w.walletId} FOR UPDATE`;
    try {
      await sendCommand(
        sqs,
        queues.urls.commands,
        wagerMessage(wager(w, 'BET', '10.00')),
        w.walletId,
      );
      const dead = await drainQueue(sqs, queues.urls.dlq, {
        until: (messages) => messages.length >= 1,
        timeoutMs: 60_000,
      });
      expect(dead[0]?.MessageAttributes?.['deadLetterReason']?.StringValue).toBe(
        'max-attempts-exceeded',
      );
    } finally {
      await reserved`ROLLBACK`;
      await reserved.release();
    }
    expect(await walletBalance(sql, w.walletId)).toBe('100.00');
    const status = await request(api.baseUrl, 'GET', `/wallets/${w.walletId}`);
    expect(status.body['version']).toBe(1);
  }, 90_000);

  test('messages released behind a retrying one in the same group do not spend their attempts', async () => {
    const first = await wallet('100.00');
    const second = await wallet('100.00');
    const group = `group-${newId()}`;
    const behind = wagerMessage(wager(second, 'BET', '10.00'));
    const blocker = await sql.reserve();
    await blocker`BEGIN`;
    await blocker`SELECT id FROM wallets WHERE id = ${first.walletId} FOR UPDATE`;
    await blocker`SELECT id FROM wallets WHERE id = ${second.walletId} FOR UPDATE`;
    try {
      await sendCommand(
        sqs,
        queues.urls.commands,
        wagerMessage(wager(first, 'BET', '10.00')),
        group,
      );
      await sendCommand(sqs, queues.urls.commands, behind, group);
      const dead = await drainQueue(sqs, queues.urls.dlq, {
        until: (messages) => messages.some((message) => message.Body?.includes(first.walletId)),
        timeoutMs: 60_000,
      });
      expect(dead.some((message) => message.Body?.includes(second.walletId))).toBe(false);
      await eventually(
        () => deliveryFailures(behind.messageId),
        (failures) => failures >= 1,
        30_000,
      );
    } finally {
      await blocker`ROLLBACK`;
      await blocker.release();
    }
    await eventually(
      () => walletBalance(sql, second.walletId),
      (balance) => balance === '90.00',
      30_000,
    );
    expect(await walletBalance(sql, first.walletId)).toBe('100.00');
    const dlq = await drainQueue(sqs, queues.urls.dlq, { idleRounds: 1 });
    expect(dlq.some((message) => message.Body?.includes(second.walletId))).toBe(false);
  }, 120_000);

  test('an ack that fails after commit neither stops the consumer nor duplicates the effect', async () => {
    const ackQueues = await createTestQueues(sqs, 'ack-fault');
    const faulty = await AppInstance.start({
      name: 'sqs-ack-fault',
      queues: ackQueues,
      workers: ['consumer'],
      env: {
        FAULT_INJECTION: 'true',
        FAULT_POINTS: 'consumer:ack',
        SQS_VISIBILITY_TIMEOUT_SECONDS: '2',
      },
    });
    try {
      const w = await wallet('100.00');
      await sendCommand(
        sqs,
        ackQueues.urls.commands,
        wagerMessage(wager(w, 'BET', '25.00')),
        w.walletId,
      );
      await eventually(
        () => metricValue(faulty.baseUrl, 'wagering_duplicates_total', 'layer="inbox"'),
        (value) => value >= 1,
        30_000,
      );
      expect(faulty.exitCode).toBeNull();
      expect((await request(faulty.baseUrl, 'GET', '/health/ready')).status).toBe(200);
      expect(
        await metricValue(
          faulty.baseUrl,
          'wagering_retries_total',
          'operation="sqs-ack",reason="ack-failed"',
        ),
      ).toBeGreaterThanOrEqual(2);
      expect(await walletBalance(sql, w.walletId)).toBe('75.00');
      expect(await countLedgerEntries(sql, w.walletId, 'DEBIT')).toBe(1);
    } finally {
      await faulty.kill();
    }
  }, 60_000);
});
