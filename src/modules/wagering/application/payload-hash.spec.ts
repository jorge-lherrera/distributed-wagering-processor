import { describe, expect, test } from 'bun:test';
import { Money } from '../../../shared/domain/money';
import { WagerTransactionKind } from '../domain/transaction/wager-transaction-kind';
import {
  type WagerTransactionInput,
  wagerBusinessFields,
} from './commands/process-wager-transaction.use-case';
import { canonicalJson, computePayloadHash } from './payload-hash';

const input: WagerTransactionInput = {
  providerId: 'provider-a',
  externalTransactionId: 'transaction-123',
  playerId: '0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1',
  walletId: '0192f291-27dd-7d3f-8071-5f8685deef37',
  roundId: 'round-987',
  gameId: 'fortune-chimp',
  kind: WagerTransactionKind.Bet,
  money: Money.from({ amount: '25.00', currency: 'BRL' }),
  referenceExternalTransactionId: undefined,
};

describe('payload hash', () => {
  test('canonical JSON sorts keys recursively and drops undefined values', () => {
    expect(canonicalJson({ b: 1, a: { d: 'x', c: [2, { f: 1, e: 0 }] }, z: undefined })).toBe(
      '{"a":{"c":[2,{"e":0,"f":1}],"d":"x"},"b":1}',
    );
  });

  test('is independent of key order and is a sha-256 hex digest', () => {
    const hash = computePayloadHash({ a: 1, b: 2 });
    expect(hash).toBe(computePayloadHash({ b: 2, a: 1 }));
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  test('the same idempotency key with a divergent payload produces a different hash', () => {
    const original = computePayloadHash(wagerBusinessFields(input));
    expect(computePayloadHash(wagerBusinessFields({ ...input }))).toBe(original);
    expect(
      computePayloadHash(
        wagerBusinessFields({ ...input, money: Money.from({ amount: '25.01', currency: 'BRL' }) }),
      ),
    ).not.toBe(original);
    expect(computePayloadHash(wagerBusinessFields({ ...input, roundId: 'round-988' }))).not.toBe(
      original,
    );
  });
});
