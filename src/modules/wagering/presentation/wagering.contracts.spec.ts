import { describe, expect, test } from 'bun:test';
import {
  IDEMPOTENCY_KEY_MAX,
  idempotencyKeySchema,
  wagerTransactionDataSchema,
} from './wagering.contracts';

const body = {
  providerId: 'provider-a',
  externalTransactionId: 'transaction-123',
  playerId: '0192F28F-5DC0-7D58-BDB2-814AD6A0F4A1',
  walletId: '0192F291-27DD-7D3F-8071-5F8685DEEF37',
  roundId: 'round-987',
  gameId: 'fortune-chimp',
  kind: 'BET',
  money: { amount: '25.00', currency: 'BRL' },
};

describe('wager transaction contract', () => {
  test('normalizes UUIDs to lowercase so they compare equal to the stored ids', () => {
    const parsed = wagerTransactionDataSchema.parse(body);
    expect(parsed.playerId).toBe('0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1');
    expect(parsed.walletId).toBe('0192f291-27dd-7d3f-8071-5f8685deef37');
  });

  test('rejects the reserved internal provider id', () => {
    expect(wagerTransactionDataSchema.safeParse({ ...body, providerId: 'internal' }).success).toBe(
      false,
    );
  });

  test('the idempotency key fits the default {providerId}:{externalTransactionId} at full length', () => {
    const longest = `${'p'.repeat(128)}:${'x'.repeat(128)}`;
    expect(longest).toHaveLength(IDEMPOTENCY_KEY_MAX);
    expect(idempotencyKeySchema.safeParse(longest).success).toBe(true);
    expect(idempotencyKeySchema.safeParse(`${longest}x`).success).toBe(false);
    expect(idempotencyKeySchema.safeParse('   ').success).toBe(false);
  });
});
