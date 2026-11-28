import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { CreateQueueCommand, type Message, type SQSClient } from '@aws-sdk/client-sqs';
import type { SQL } from 'bun';
import { AppInstance, startInstances, stopAll } from '../support/app-instance';
import { eventually, openWallet, submit, wager } from '../support/api';
import { assertLedgerInvariant, ownerSql } from '../support/database';
import { createTestQueues, drainQueue, sqsClient, type TestQueues } from '../support/queues';

let sql: SQL;
let sqs: SQSClient;
let api: AppInstance;
let queues: TestQueues;
const touched: string[] = [];

interface Envelope {
  eventId: string;
  eventType: string;
  aggregateId: string;
  correlationId: string;
  occurredAt: string;
  version: number;
  data: Record<string, unknown>;
}

function envelopes(messages: Message[]): Envelope[] {
  return messages.map((message) => JSON.parse(message.Body ?? '{}') as Envelope);
}

function walletVersionsByWallet(events: Envelope[]): Map<string, number[]> {
  const versionsByWallet = new Map<string, number[]>();
  const balanceChanges = events.filter((event) => event.eventType === 'WalletBalanceChanged');
  for (const event of balanceChanges) {
    const versions = versionsByWallet.get(event.aggregateId) ?? [];
    versions.push(event.data['walletVersion'] as number);
    versionsByWallet.set(event.aggregateId, versions);
  }
  return versionsByWallet;
}

async function pendingFor(walletIds: string[]): Promise<number> {
  const [row] = await sql`SELECT COUNT(*)::int AS n FROM outbox_messages
                          WHERE aggregate_id = ANY(${walletIds}::uuid[]) AND published_at IS NULL`;
  return (row as { n: number }).n;
}

async function outboxIdsFor(walletIds: string[]): Promise<string[]> {
  const rows: { id: string }[] =
    await sql`SELECT id FROM outbox_messages WHERE aggregate_id = ANY(${walletIds}::uuid[])`;
  return rows.map((row) => row.id).toSorted();
}

async function produceTraffic(wallets: number): Promise<string[]> {
  const ids: string[] = [];
  await Promise.all(
    Array.from({ length: wallets }, async () => {
      const w = await openWallet(api.baseUrl, '100.00');
      ids.push(w.walletId);
      touched.push(w.walletId);
      await submit(api.baseUrl, wager(w, 'BET', '10.00'));
      await submit(api.baseUrl, wager(w, 'BET', '500.00'));
      await submit(api.baseUrl, wager(w, 'LOSS', '0.00'));
    }),
  );
  return ids;
}

beforeAll(async () => {
  sql = ownerSql();
  sqs = sqsClient();
  queues = await createTestQueues(sqs, 'outbox');
  api = await AppInstance.start({ name: 'outbox-api', queues, workers: [] });
});

afterAll(async () => {
  await assertLedgerInvariant(sql, touched);
  await api.kill();
  await sql.close();
});

describe('transactional outbox', () => {
  test('events are written in the business transaction and published only by the worker', async () => {
    const walletIds = await produceTraffic(3);
    expect(await pendingFor(walletIds)).toBe(3 * 6);
    const types: { event_type: string; n: number }[] = await sql`
      SELECT event_type, COUNT(*)::int AS n FROM outbox_messages
      WHERE aggregate_id = ANY(${walletIds}::uuid[]) GROUP BY event_type ORDER BY event_type`;
    expect(types).toEqual([
      { event_type: 'WagerTransactionProcessed', n: 9 },
      { event_type: 'WagerTransactionRejected', n: 3 },
      { event_type: 'WalletBalanceChanged', n: 6 },
    ]);
  });

  test('REQ-13-C6: three concurrent publishers deliver every event, none lost, per-wallet order kept', async () => {
    const walletIds = await produceTraffic(15);
    const publishers = await startInstances(3, {
      prefix: 'publisher',
      queues,
      workers: ['outbox'],
    });
    try {
      await eventually(
        () => pendingFor(walletIds),
        (pending) => pending === 0,
        30_000,
      );
    } finally {
      await stopAll(publishers);
    }
    const expected = await outboxIdsFor(walletIds);
    const tracked = new Set(walletIds);
    const received = envelopes(await drainQueue(sqs, queues.urls.events, { idleRounds: 2 })).filter(
      (event) => tracked.has(event.aggregateId),
    );
    expect([...new Set(received.map((event) => event.eventId))].toSorted()).toEqual(expected);
    const versionsByWallet = walletVersionsByWallet(received);
    expect([...versionsByWallet.values()]).toEqual(
      [...versionsByWallet.values()].map((versions) => versions.toSorted((a, b) => a - b)),
    );
    const sample = received.find((event) => event.eventType === 'WalletBalanceChanged');
    expect(sample?.data['balanceAfter']).toEqual({
      amount: expect.stringMatching(/^\d+\.\d{2}$/),
      currency: 'BRL',
    });
  });

  test('broker unavailable: messages stay pending with backoff and are published once it recovers', async () => {
    const lateQueue = `evt-late-${Bun.randomUUIDv7().slice(-12)}.fifo`;
    const walletIds = await produceTraffic(2);
    const publisher = await AppInstance.start({
      name: 'publisher-late',
      queues: { ...queues, events: lateQueue },
      workers: ['outbox'],
    });
    try {
      const retried = await eventually(
        async () =>
          (await sql`SELECT COUNT(*)::int AS n FROM outbox_messages
                     WHERE aggregate_id = ANY(${walletIds}::uuid[]) AND attempts > 0
                       AND last_error IS NOT NULL AND published_at IS NULL`) as { n: number }[],
        (rows) => (rows[0]?.n ?? 0) > 0,
      );
      expect(retried[0]?.n).toBeGreaterThan(0);
      const lateUrl = (
        await sqs.send(
          new CreateQueueCommand({
            QueueName: lateQueue,
            Attributes: { FifoQueue: 'true', ContentBasedDeduplication: 'false' },
          }),
        )
      ).QueueUrl as string;
      await eventually(
        () => pendingFor(walletIds),
        (pending) => pending === 0,
        60_000,
      );
      const received = envelopes(await drainQueue(sqs, lateUrl, { idleRounds: 2 }));
      const expected = await outboxIdsFor(walletIds);
      expect(expected.every((id) => received.some((event) => event.eventId === id))).toBe(true);
    } finally {
      await publisher.kill();
    }
  }, 90_000);
});
