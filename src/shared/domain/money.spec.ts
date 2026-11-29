import { describe, expect, test } from 'bun:test';
import { CurrencyMismatchError, InvalidMoneyError, Money } from './money';

const brl = (amount: string) => Money.from({ amount, currency: 'BRL' });

describe('Money', () => {
  test('keeps exact decimal arithmetic with a fixed scale of 2', () => {
    expect(brl('0.10').add(brl('0.20')).toJSON()).toEqual({ amount: '0.30', currency: 'BRL' });
    expect(brl('100.00').subtract(brl('80.00')).amount).toBe('20.00');
    expect(brl('99999999999999999.99').subtract(brl('0.01')).amount).toBe('99999999999999999.98');
    expect(brl('1.00').subtract(brl('1.01')).toJSON()).toEqual({
      amount: '-0.01',
      currency: 'BRL',
    });
  });

  test('is immutable: operations return new instances', () => {
    const original = brl('10.00');
    const sum = original.add(brl('5.00'));
    expect(original.amount).toBe('10.00');
    expect(sum).not.toBe(original);
  });

  test('negate, comparisons and equality', () => {
    expect(brl('5.00').negate().isNegative()).toBe(true);
    expect(Money.zero('BRL').isZero()).toBe(true);
    expect(brl('0.01').isPositive()).toBe(true);
    expect(brl('1.00').isLessThan(brl('1.01'))).toBe(true);
    expect(brl('1.00').equals(brl('1.00'))).toBe(true);
    expect(brl('1.00').equals(Money.from({ amount: '1.00', currency: 'USD' }))).toBe(false);
    expect(brl('12.30').toString()).toBe('12.30 BRL');
  });

  test.each([
    ['NaN'],
    ['Infinity'],
    ['1e3'],
    [''],
    ['1'],
    ['1.0'],
    ['1.001'],
    ['-1.00'],
    ['+1.00'],
    [' 1.00'],
    ['01.00'],
    ['1,00'],
    ['100000000000000000.00'],
  ])('rejects invalid amount %p without rounding', (amount) => {
    expect(() => brl(amount)).toThrow(InvalidMoneyError);
  });

  test('rejects numbers passed where a decimal string is required', () => {
    expect(() => Money.from({ amount: 25 as unknown as string, currency: 'BRL' })).toThrow(
      InvalidMoneyError,
    );
  });

  test.each([['brl'], ['BR'], ['BRLL'], ['']])('rejects invalid currency %p', (currency) => {
    expect(() => Money.from({ amount: '1.00', currency })).toThrow(InvalidMoneyError);
  });

  test('knows whether a result still fits the storable range of numeric(19,2)', () => {
    const max = brl('99999999999999999.99');
    expect(max.isWithinRange()).toBe(true);
    expect(max.negate().isWithinRange()).toBe(true);
    expect(max.add(brl('0.01')).isWithinRange()).toBe(false);
  });

  test('operations across currencies raise a domain error', () => {
    const usd = Money.from({ amount: '1.00', currency: 'USD' });
    expect(() => brl('1.00').add(usd)).toThrow(CurrencyMismatchError);
    expect(() => brl('1.00').subtract(usd)).toThrow(CurrencyMismatchError);
    expect(() => brl('1.00').isLessThan(usd)).toThrow(CurrencyMismatchError);
  });
});
