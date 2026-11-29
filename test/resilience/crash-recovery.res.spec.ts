import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Message, SQSClient } from '@aws-sdk/client-sqs';
import type { SQL } from 'bun';
import { AppInstance, startInstances, stopAll } from '../support/app-instance';
import { eventually, openWallet, submit, wager } from '../support/api';
import {
  assertLedgerInvariant,
  countLedgerEntries,
  ownerSql,
  transactionsOf,
  walletBalance,
} from '../support/database';
import { metricValue, wagerMessage } from '../support/messages';
import { createTestQueues, drainQueue, sendCommand, sqsClient } from '../support/queues';

let sql: SQL;
let sqs: SQSClient;
const touched: string[] = [];
const instances: AppInstance[] = [];

async function launch(
  name: string,
  queues: Awaited<ReturnType<typeof createTestQueues>>,
  workers: string[],
  env: Record<string, string> = {},
): Promise<AppInstance> {
  const instance = await AppInstance.start({ name, queues, workers, env });
  instances.push(instance);
  return instance;
}

async function sendInOrder(
  queues: Awaited<ReturnType<typeof createTestQueues>>,
  bets: ReturnType<typeof wager>[],
): Promise<void> {
  for (const bet of bets) {
    await sendCommand(sqs, queues.urls.commands, wagerMessage(bet), bet.walletId);
  }
}

beforeAll(() => {
  sql = ownerSql();
  sqs = sqsClient();
});

afterAll(async () => {
  await assertLedgerInvariant(sql, touched);
  await stopAll(instances);
  await sql.close();
});

describe('crash recovery', () => {
  test('REQ-13-C5: worker killed after commit and before ack — redelivery does not duplicate the debit', async () => {
    const queues = await createTestQueues(sqs, 'crash-ack');
    const api = await launch('crash-ack-api', queues, []);
    const w = await openWallet(api.baseUrl, '100.00');
    touched.push(w.walletId);
    const crashing = await launch('crash-ack-worker', queues, ['consumer'], {
      FAULT_INJECTION: 'true',
      FAULT_POINTS: 'consumer:after-commit-before-ack',
      SQS_VISIBILITY_TIMEOUT_SECONDS: '3',
    });
    await sendCommand(
      sqs,
      queues.urls.commands,
      wagerMessage(wager(w, 'BET', '40.00')),
      w.walletId,
    );
    expect(await crashing.exited()).toBe(137);
    expect(await walletBalance(sql, w.walletId)).toBe('60.00');

    const healthy = await launch('crash-ack-recovered', queues, ['consumer'], {
      SQS_VISIBILITY_TIMEOUT_SECONDS: '3',
    });
    await eventually(
      () => metricValue(healthy.baseUrl, 'wagering_duplicates_total', 'layer="inbox"'),
      (value) => value >= 1,
      20_000,
    );
    expect(await walletBalance(sql, w.walletId)).toBe('60.00');
    expect(await countLedgerEntries(sql, w.walletId, 'DEBIT')).toBe(1);
  }, 60_000);

  test('a crash before commit rolls everything back and the redelivery applies it once', async () => {
    const queues = await createTestQueues(sqs, 'crash-commit');
    const api = await launch('crash-commit-api', queues, []);
    const w = await openWallet(api.baseUrl, '100.00');
    touched.push(w.walletId);
    const crashing = await launch('crash-commit-worker', queues, ['consumer'], {
      FAULT_INJECTION: 'true',
      FAULT_POINTS: 'process-transaction:before-commit',
      SQS_VISIBILITY_TIMEOUT_SECONDS: '3',
    });
    await sendCommand(
      sqs,
      queues.urls.commands,
      wagerMessage(wager(w, 'BET', '40.00')),
      w.walletId,
    );
    expect(await crashing.exited()).toBe(137);
    expect(await walletBalance(sql, w.walletId)).toBe('100.00');
    expect(
      (await transactionsOf(sql, w.walletId)).filter((row) => row.kind === 'BET'),
    ).toHaveLength(0);
    await launch('crash-commit-recovered', queues, ['consumer'], {
      SQS_VISIBILITY_TIMEOUT_SECONDS: '3',
    });
    await eventually(
      () => walletBalance(sql, w.walletId),
      (balance) => balance === '60.00',
      20_000,
    );
    expect(await countLedgerEntries(sql, w.walletId, 'DEBIT')).toBe(1);
  }, 60_000);

  test('outbox: committed events survive a publisher crash and another instance publishes them', async () => {
    const queues = await createTestQueues(sqs, 'crash-outbox');
    const api = await launch('crash-outbox-api', queues, []);
    const flusher = await launch('crash-outbox-flusher', queues, ['outbox']);
    await eventually(
      async () =>
        (
          (await sql`SELECT COUNT(*)::int AS n FROM outbox_messages WHERE published_at IS NULL`) as {
            n: number;
          }[]
        )[0]?.n,
      (n) => n === 0,
      60_000,
    );
    await flusher.kill();
    const w = await openWallet(api.baseUrl, '100.00');
    touched.push(w.walletId);
    await submit(api.baseUrl, wager(w, 'BET', '10.00'));
    const crashing = await AppInstance.spawnExpectingExit({
      name: 'crash-outbox-publisher',
      queues,
      workers: ['outbox'],
      env: { FAULT_INJECTION: 'true', FAULT_POINTS: 'outbox:after-publish-before-mark' },
    });
    instances.push(crashing);
    expect(await crashing.exited()).toBe(137);
    const expected: { id: string }[] =
      await sql`SELECT id FROM outbox_messages WHERE aggregate_id = ${w.walletId}`;
    const [pending] = (await sql`SELECT COUNT(*)::int AS n FROM outbox_messages
                                 WHERE aggregate_id = ${w.walletId} AND published_at IS NULL`) as {
      n: number;
    }[];
    expect(pending?.n).toBe(expected.length);

    await launch('crash-outbox-recovered', queues, ['outbox']);
    await eventually(
      async () =>
        (
          (await sql`SELECT COUNT(*)::int AS n FROM outbox_messages
                    WHERE aggregate_id = ${w.walletId} AND published_at IS NULL`) as { n: number }[]
        )[0]?.n,
      (n) => n === 0,
    );
    const messages: Message[] = await drainQueue(sqs, queues.urls.events, { idleRounds: 2 });
    const eventIds = messages
      .map(
        (message) => JSON.parse(message.Body ?? '{}') as { eventId: string; aggregateId: string },
      )
      .filter((event) => event.aggregateId === w.walletId)
      .map((event) => event.eventId);
    expect([...new Set(eventIds)].toSorted()).toEqual(expected.map((row) => row.id).toSorted());
  }, 60_000);

  test('REQ-13-C8: instances killed and restarted mid-traffic end consistent', async () => {
    const queues = await createTestQueues(sqs, 'restart');
    const cluster = await startInstances(3, {
      prefix: 'restart',
      queues,
      workers: ['consumer', 'outbox'],
      env: { SQS_VISIBILITY_TIMEOUT_SECONDS: '5' },
    });
    instances.push(...cluster);
    const wallets = await Promise.all(
      Array.from({ length: 6 }, () => openWallet((cluster[0] as AppInstance).baseUrl, '200.00')),
    );
    touched.push(...wallets.map((w) => w.walletId));
    const bets = wallets.flatMap((w) => Array.from({ length: 10 }, () => wager(w, 'BET', '7.00')));
    await sendInOrder(queues, bets.slice(0, 21));
    await eventually(
      async () =>
        (
          await Promise.all(wallets.map((w) => countLedgerEntries(sql, w.walletId, 'DEBIT')))
        ).reduce((total, count) => total + count, 0),
      (debited) => debited >= 3,
      20_000,
      20,
    );
    await (cluster[1] as AppInstance).kill();
    await sendInOrder(queues, bets.slice(21));
    const httpRetries = await Promise.allSettled(
      bets.slice(0, 15).map((bet) => submit((cluster[0] as AppInstance).baseUrl, bet)),
    );
    expect(httpRetries.every((result) => result.status === 'fulfilled')).toBe(true);
    await (cluster[2] as AppInstance).restart();
    await (cluster[1] as AppInstance).launch();
    await Promise.all(
      wallets.map((w) =>
        eventually(
          () => walletBalance(sql, w.walletId),
          (balance) => balance === '130.00',
          45_000,
        ),
      ),
    );
    const debits = await Promise.all(
      wallets.map((w) => countLedgerEntries(sql, w.walletId, 'DEBIT')),
    );
    expect(debits.every((count) => count === 10)).toBe(true);
    await assertLedgerInvariant(
      sql,
      wallets.map((w) => w.walletId),
    );
  }, 120_000);

  test.skipIf(process.platform === 'win32')(
    'SIGTERM finishes the in-flight message, releases the rest at once and drains cleanly',
    async () => {
      const queues = await createTestQueues(sqs, 'sigterm');
      const api = await launch('sigterm-api', queues, []);
      const w = await openWallet(api.baseUrl, '500.00');
      touched.push(w.walletId);
      const worker = await launch('sigterm-worker', queues, ['consumer'], {
        DATABASE_LOCK_TIMEOUT_MS: '10000',
        DATABASE_STATEMENT_TIMEOUT_MS: '15000',
      });
      const blocker = await sql.reserve();
      await blocker`BEGIN`;
      await blocker`SELECT id FROM wallets WHERE id = ${w.walletId} FOR UPDATE`;
      for (let index = 0; index < 30; index += 1) {
        await sendCommand(
          sqs,
          queues.urls.commands,
          wagerMessage(wager(w, 'BET', '5.00')),
          w.walletId,
        );
      }
      await eventually(
        async () =>
          (
            (await sql`SELECT COUNT(*)::int AS n FROM pg_stat_activity
                       WHERE wait_event_type = 'Lock' AND datname = current_database()`) as {
              n: number;
            }[]
          )[0]?.n ?? 0,
        (waiting) => waiting >= 1,
        20_000,
      );
      const stoppedAt = Date.now();
      const exit = worker.stop();
      await eventually(
        () => worker.log(),
        (log) => log.includes('SQS consumer draining'),
        5_000,
        50,
      );
      await blocker`ROLLBACK`;
      await blocker.release();
      expect([0, 143]).toContain(await exit);
      expect(Date.now() - stoppedAt).toBeLessThan(8_000);
      expect(await worker.log()).toMatch(/"drained":true.*SQS consumer stopped/);
      expect(await countLedgerEntries(sql, w.walletId, 'DEBIT')).toBe(1);

      await launch('sigterm-successor', queues, ['consumer']);
      await eventually(
        () => walletBalance(sql, w.walletId),
        (balance) => balance === '350.00',
        20_000,
      );
      expect(await countLedgerEntries(sql, w.walletId, 'DEBIT')).toBe(30);
    },
    90_000,
  );
});
