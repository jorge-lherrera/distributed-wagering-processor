import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { SQL } from 'bun';
import { AppInstance } from '../support/app-instance';
import { brl, newId, openWallet, request, submit, wager } from '../support/api';
import {
  assertLedgerInvariant,
  countLedgerEntries,
  outboxEventsOf,
  ownerSql,
  walletBalance,
} from '../support/database';
import { createTestQueues, sqsClient } from '../support/queues';

let app: AppInstance;
let sql: SQL;
const touched: string[] = [];

async function wallet(amount: string): Promise<{ walletId: string; playerId: string }> {
  const created = await openWallet(app.baseUrl, amount);
  touched.push(created.walletId);
  return created;
}

beforeAll(async () => {
  sql = ownerSql();
  const queues = await createTestQueues(sqsClient(), 'http');
  app = await AppInstance.start({ name: 'http-api', queues, workers: [] });
});

afterAll(async () => {
  await assertLedgerInvariant(sql, touched);
  await app.kill();
  await sql.close();
});

describe('POST /wallets', () => {
  test('creates the wallet with an OPENING credit, ledger entry and events in one transaction', async () => {
    const playerId = newId();
    const response = await request<Record<string, unknown> & { id: string }>(
      app.baseUrl,
      'POST',
      '/wallets',
      {
        playerId,
        initialBalance: brl('1000.00'),
      },
    );
    expect(response.status).toBe(201);
    expect(response.body).toEqual({
      id: expect.any(String),
      playerId,
      balance: brl('1000.00'),
      version: 1,
    });
    touched.push(response.body.id);
    expect(await countLedgerEntries(sql, response.body.id, 'CREDIT')).toBe(1);
    const events = await outboxEventsOf(sql, response.body.id);
    expect(events.map((event) => event.event_type)).toEqual([
      'WagerTransactionProcessed',
      'WalletBalanceChanged',
    ]);
  });

  test('a zero initial balance creates no OPENING transaction', async () => {
    const { walletId } = await wallet('0.00');
    expect(await countLedgerEntries(sql, walletId)).toBe(0);
    expect(await outboxEventsOf(sql, walletId)).toEqual([]);
  });

  test('a second wallet for the same player and currency is a conflict', async () => {
    const { playerId } = await wallet('10.00');
    const duplicate = await request(app.baseUrl, 'POST', '/wallets', {
      playerId,
      initialBalance: brl('5.00'),
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body['code']).toBe('WALLET_ALREADY_EXISTS');
    const otherCurrency = await request<{ id: string }>(app.baseUrl, 'POST', '/wallets', {
      playerId,
      initialBalance: { amount: '5.00', currency: 'USD' },
    });
    expect(otherCurrency.status).toBe(201);
    touched.push(otherCurrency.body.id);
  });

  test.each([
    ['number amount', { amount: 10, currency: 'BRL' }],
    ['three decimals', { amount: '10.001', currency: 'BRL' }],
    ['scientific notation', { amount: '1e3', currency: 'BRL' }],
    ['negative', { amount: '-1.00', currency: 'BRL' }],
    ['empty', { amount: '', currency: 'BRL' }],
    ['bad currency', { amount: '1.00', currency: 'brl' }],
  ])('rejects invalid money (%s) with 400', async (_label, initialBalance) => {
    const response = await request(app.baseUrl, 'POST', '/wallets', {
      playerId: newId(),
      initialBalance,
    });
    expect(response.status).toBe(400);
    expect(response.headers.get('content-type')).toContain('application/problem+json');
    expect(response.body['code']).toBe('INVALID_PAYLOAD');
  });
});

describe('POST /wagering/transactions', () => {
  test('BET debits, replay returns the original result, divergent payload is a conflict', async () => {
    const w = await wallet('1000.00');
    const bet = wager(w, 'BET', '25.00');
    const first = await submit(app.baseUrl, bet);
    expect(first.status).toBe(201);
    expect(first.body).toEqual({
      transactionId: expect.any(String),
      status: 'PROCESSED',
      balance: brl('975.00'),
      idempotentReplay: false,
    });

    await submit(app.baseUrl, wager(w, 'BET', '100.00'));
    const replay = await submit(app.baseUrl, bet);
    expect(replay.status).toBe(201);
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
    expect(replay.body).toEqual({ ...first.body, idempotentReplay: true });

    const conflict = await submit(app.baseUrl, { ...bet, money: brl('26.00') });
    expect(conflict.status).toBe(409);
    expect(conflict.body['code']).toBe('IDEMPOTENCY_CONFLICT');

    const otherKey = await submit(app.baseUrl, bet, 'another-key');
    expect(otherKey.status).toBe(409);
    expect(await walletBalance(sql, w.walletId)).toBe('875.00');
  });

  test('BET without funds is rejected with 422 INSUFFICIENT_FUNDS and no ledger entry', async () => {
    const w = await wallet('10.00');
    const response = await submit(app.baseUrl, wager(w, 'BET', '10.01'));
    expect(response.status).toBe(422);
    expect(response.body).toMatchObject({
      status: 'REJECTED',
      failureCode: 'INSUFFICIENT_FUNDS',
      balance: brl('10.00'),
    });
    expect(await countLedgerEntries(sql, w.walletId)).toBe(1);
  });

  test('WIN credits, LOSS records without moving the balance', async () => {
    const w = await wallet('100.00');
    const bet = wager(w, 'BET', '20.00');
    await submit(app.baseUrl, bet);
    const win = await submit(
      app.baseUrl,
      wager(w, 'WIN', '50.00', { referenceExternalTransactionId: bet.externalTransactionId }),
    );
    expect(win.body).toMatchObject({ status: 'PROCESSED', balance: brl('130.00') });
    const loss = await submit(app.baseUrl, wager(w, 'LOSS', '0.00', { roundId: 'round-2' }));
    expect(loss.status).toBe(201);
    expect(loss.body).toMatchObject({ status: 'PROCESSED', balance: brl('130.00') });
    expect(await countLedgerEntries(sql, w.walletId)).toBe(3);
  });

  test('REFUND reverts a BET exactly once; a second reversal of any kind is rejected', async () => {
    const w = await wallet('100.00');
    const bet = wager(w, 'BET', '40.00');
    await submit(app.baseUrl, bet);
    const refund = await submit(
      app.baseUrl,
      wager(w, 'REFUND', '40.00', { referenceExternalTransactionId: bet.externalTransactionId }),
    );
    expect(refund.body).toMatchObject({ status: 'PROCESSED', balance: brl('100.00') });
    const secondRefund = await submit(
      app.baseUrl,
      wager(w, 'REFUND', '40.00', { referenceExternalTransactionId: bet.externalTransactionId }),
    );
    expect(secondRefund.body).toMatchObject({
      status: 'REJECTED',
      failureCode: 'REFERENCE_ALREADY_REVERSED',
    });
    const rollback = await submit(
      app.baseUrl,
      wager(w, 'ROLLBACK', '40.00', { referenceExternalTransactionId: bet.externalTransactionId }),
    );
    expect(rollback.body).toMatchObject({
      status: 'REJECTED',
      failureCode: 'REFERENCE_ALREADY_REVERSED',
    });
    expect(await walletBalance(sql, w.walletId)).toBe('100.00');
  });

  test('ROLLBACK of a WIN debits and is rejected distinctly when it would overdraw', async () => {
    const w = await wallet('10.00');
    const win = wager(w, 'WIN', '50.00');
    await submit(app.baseUrl, win);
    await submit(app.baseUrl, wager(w, 'BET', '55.00'));
    const rollback = await submit(
      app.baseUrl,
      wager(w, 'ROLLBACK', '50.00', { referenceExternalTransactionId: win.externalTransactionId }),
    );
    expect(rollback.status).toBe(422);
    expect(rollback.body).toMatchObject({
      status: 'REJECTED',
      failureCode: 'REVERSAL_WOULD_OVERDRAW',
      balance: brl('5.00'),
    });
  });

  test.each([
    ['REFUND of a WIN', 'WIN', 'REFUND', {}, 'REFERENCE_KIND_NOT_ALLOWED'],
    ['different amount', 'BET', 'REFUND', { money: brl('1.00') }, 'REFERENCE_AMOUNT_MISMATCH'],
    ['different round', 'BET', 'ROLLBACK', { roundId: 'other' }, 'REFERENCE_MISMATCH'],
  ] as const)('rejects reversal with %s', async (_label, referenceKind, kind, overrides, code) => {
    const w = await wallet('100.00');
    const reference = wager(w, referenceKind, '10.00');
    await submit(app.baseUrl, reference);
    const response = await submit(
      app.baseUrl,
      wager(w, kind, '10.00', {
        referenceExternalTransactionId: reference.externalTransactionId,
        ...overrides,
      }),
    );
    expect(response.status).toBe(422);
    expect(response.body['failureCode']).toBe(code);
  });

  test('currency and owner mismatches are business rejections', async () => {
    const w = await wallet('100.00');
    const currency = await submit(app.baseUrl, {
      ...wager(w, 'BET', '1.00'),
      money: { amount: '1.00', currency: 'USD' },
    });
    expect(currency.body).toMatchObject({ status: 'REJECTED', failureCode: 'CURRENCY_MISMATCH' });
    const owner = await submit(app.baseUrl, wager({ ...w, playerId: newId() }, 'BET', '1.00'));
    expect(owner.body).toMatchObject({ status: 'REJECTED', failureCode: 'WALLET_PLAYER_MISMATCH' });
    expect(owner.body['balance']).toBeUndefined();
  });

  test('reversal before its reference is accepted as PENDING_REFERENCE (202)', async () => {
    const w = await wallet('100.00');
    const response = await submit(
      app.baseUrl,
      wager(w, 'ROLLBACK', '10.00', { referenceExternalTransactionId: `missing-${newId()}` }),
    );
    expect(response.status).toBe(202);
    expect(response.body['status']).toBe('PENDING_REFERENCE');
  });

  test('contract violations are 400, unknown wallets 404', async () => {
    const w = await wallet('100.00');
    const missingKey = await request(
      app.baseUrl,
      'POST',
      '/wagering/transactions',
      wager(w, 'BET', '1.00'),
    );
    expect(missingKey.status).toBe(400);
    expect(missingKey.body['code']).toBe('IDEMPOTENCY_KEY_REQUIRED');
    const opening = await submit(app.baseUrl, wager(w, 'OPENING', '1.00'));
    expect(opening.status).toBe(400);
    const refundWithoutReference = await submit(app.baseUrl, wager(w, 'REFUND', '1.00'));
    expect(refundWithoutReference.status).toBe(400);
    const unknownField = await submit(app.baseUrl, {
      ...wager(w, 'BET', '1.00'),
      extra: true,
    } as never);
    expect(unknownField.status).toBe(400);
    const malformed = await request(app.baseUrl, 'POST', '/wagering/transactions', '{', {
      'Idempotency-Key': 'x',
    });
    expect(malformed.status).toBe(400);
    const unknownWallet = await submit(
      app.baseUrl,
      wager({ walletId: newId(), playerId: newId() }, 'BET', '1.00'),
    );
    expect(unknownWallet.status).toBe(404);
    expect(unknownWallet.body['code']).toBe('WALLET_NOT_FOUND');
    const reservedProvider = await submit(
      app.baseUrl,
      wager(w, 'BET', '1.00', { providerId: 'internal' }),
    );
    expect(reservedProvider.status).toBe(400);
  });

  test('uppercase UUIDs are the same wallet and player: processed, and a replay in another case is a replay', async () => {
    const w = await wallet('100.00');
    const body = wager(w, 'BET', '10.00');
    const upper = await submit(app.baseUrl, {
      ...body,
      walletId: w.walletId.toUpperCase(),
      playerId: w.playerId.toUpperCase(),
    });
    expect(upper.status).toBe(201);
    expect(upper.body).toMatchObject({ status: 'PROCESSED', balance: brl('90.00') });
    const lower = await submit(app.baseUrl, body);
    expect(lower.status).toBe(201);
    expect(lower.body['idempotentReplay']).toBe(true);
    expect(await countLedgerEntries(sql, w.walletId, 'DEBIT')).toBe(1);
  });

  test('idempotency keys are scoped per provider and the longest default key is accepted', async () => {
    const w = await wallet('100.00');
    const sharedKey = `shared-${newId()}`;
    const first = await submit(app.baseUrl, wager(w, 'BET', '1.00'), sharedKey);
    const otherProvider = await submit(
      app.baseUrl,
      wager(w, 'BET', '1.00', { providerId: 'provider-b' }),
      sharedKey,
    );
    expect(first.status).toBe(201);
    expect(otherProvider.status).toBe(201);
    expect(otherProvider.body['transactionId']).not.toBe(first.body['transactionId']);
    const longest = wager(w, 'BET', '1.00', {
      providerId: 'p'.repeat(128),
      externalTransactionId: `x-${newId()}`.padEnd(128, 'x'),
    });
    expect((await submit(app.baseUrl, longest)).status).toBe(201);
  });

  test('a credit beyond the storable range is a 422 BALANCE_LIMIT_EXCEEDED, not a 500', async () => {
    const w = await wallet('99999999999999999.00');
    const win = await submit(app.baseUrl, wager(w, 'WIN', '1.00'));
    expect(win.status).toBe(422);
    expect(win.body).toMatchObject({ status: 'REJECTED', failureCode: 'BALANCE_LIMIT_EXCEEDED' });
    expect(await walletBalance(sql, w.walletId)).toBe('99999999999999999.00');
  });
});

describe('queries and reconciliation', () => {
  test('ledger pages with a stable opaque cursor', async () => {
    const w = await wallet('100.00');
    for (let index = 0; index < 4; index += 1) {
      await submit(app.baseUrl, wager(w, 'BET', '1.00'));
    }
    const first = await request<{ entries: { walletVersion: number }[]; nextCursor: string }>(
      app.baseUrl,
      'GET',
      `/wallets/${w.walletId}/ledger?limit=2`,
    );
    expect(first.body.entries.map((entry) => entry.walletVersion)).toEqual([5, 4]);
    const second = await request<{ entries: { walletVersion: number }[]; nextCursor: string }>(
      app.baseUrl,
      'GET',
      `/wallets/${w.walletId}/ledger?limit=2&cursor=${first.body.nextCursor}`,
    );
    expect(second.body.entries.map((entry) => entry.walletVersion)).toEqual([3, 2]);
    const bad = await request(app.baseUrl, 'GET', `/wallets/${w.walletId}/ledger?cursor=nope`);
    expect(bad.status).toBe(400);
    const emptyCursor = await request<{ entries: unknown[] }>(
      app.baseUrl,
      'GET',
      `/wallets/${w.walletId}/ledger?cursor=&limit=50`,
    );
    expect(emptyCursor.status).toBe(200);
    expect(emptyCursor.body.entries).toHaveLength(5);
  });

  test('transaction lookups by id and by provider id', async () => {
    const w = await wallet('100.00');
    const bet = wager(w, 'BET', '5.00');
    const submitted = await submit(app.baseUrl, bet);
    const byId = await request(
      app.baseUrl,
      'GET',
      `/wagering/transactions/${submitted.body['transactionId']}`,
    );
    expect(byId.status).toBe(200);
    expect(byId.body).toMatchObject({ status: 'PROCESSED', kind: 'BET', money: brl('5.00') });
    const byExternal = await request(
      app.baseUrl,
      'GET',
      `/providers/provider-a/wagering/transactions/${bet.externalTransactionId}`,
    );
    expect(byExternal.body['id']).toBe(submitted.body['transactionId']);
    const missing = await request(app.baseUrl, 'GET', `/wagering/transactions/${newId()}`);
    expect(missing.status).toBe(404);
  });

  test('reconciliation reports a consistent wallet', async () => {
    const w = await wallet('975.00');
    await submit(app.baseUrl, wager(w, 'BET', '75.00'));
    const response = await request(app.baseUrl, 'POST', `/wallets/${w.walletId}/reconciliation`);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      walletId: w.walletId,
      storedBalance: brl('900.00'),
      calculatedBalance: brl('900.00'),
      difference: brl('0.00'),
      consistent: true,
      checkedEntries: 2,
    });
  });

  test('health and metrics are open', async () => {
    expect((await fetch(`${app.baseUrl}/health/live`)).status).toBe(200);
    const ready = await request(app.baseUrl, 'GET', '/health/ready');
    expect(ready.status).toBe(200);
    expect(ready.body['status']).toBe('ok');
    const metrics = await (await fetch(`${app.baseUrl}/metrics`)).text();
    expect(metrics).toContain('wagering_transactions_total');
  });
});
