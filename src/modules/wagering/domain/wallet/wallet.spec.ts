import { describe, expect, test } from 'bun:test';
import { InvariantViolationError } from '../../../../shared/domain/domain-error';
import { CurrencyMismatchError, Money } from '../../../../shared/domain/money';
import { LedgerDirection } from '../transaction/wager-transaction-kind';
import { Wallet } from './wallet';
import { WalletLedgerEntry } from './wallet-ledger-entry';

const brl = (amount: string) => Money.from({ amount, currency: 'BRL' });
const at = new Date('2026-11-27T12:00:00.000Z');
let sequence = 0;
const movement = () => ({ entryId: `e-${++sequence}`, transactionId: `t-${sequence}`, at });

function open(amount: string): ReturnType<typeof Wallet.open> {
  return Wallet.open({
    id: 'w-1',
    playerId: 'p-1',
    initialBalance: brl(amount),
    openingTransactionId: 'opening',
    openingEntryId: 'opening-entry',
    at,
  });
}

describe('Wallet', () => {
  test('opens at version 1 with an OPENING credit entry when the balance is positive', () => {
    const { wallet, openingEntry } = open('1000.00');
    expect(wallet.version).toBe(1);
    expect(wallet.balance.amount).toBe('1000.00');
    expect(openingEntry?.direction).toBe(LedgerDirection.Credit);
    expect(openingEntry?.balanceBefore.amount).toBe('0.00');
    expect(openingEntry?.balanceAfter.amount).toBe('1000.00');
    expect(openingEntry?.walletVersion).toBe(1);
  });

  test('opens without ledger entry when the initial balance is zero', () => {
    const { wallet, openingEntry } = open('0.00');
    expect(wallet.version).toBe(1);
    expect(openingEntry).toBeUndefined();
  });

  test('debit and credit return a balanced entry and bump the version', () => {
    const { wallet } = open('100.00');
    const debit = wallet.debit(brl('80.00'), movement());
    expect(debit.balanceBefore.amount).toBe('100.00');
    expect(debit.balanceAfter.amount).toBe('20.00');
    expect(debit.walletVersion).toBe(2);
    const credit = wallet.credit(brl('5.50'), movement());
    expect(credit.balanceAfter.amount).toBe('25.50');
    expect(wallet.version).toBe(3);
    expect(wallet.balance.amount).toBe('25.50');
  });

  test('never goes negative', () => {
    const { wallet } = open('100.00');
    expect(wallet.canDebit(brl('100.01'))).toBe(false);
    expect(() => wallet.debit(brl('100.01'), movement())).toThrow(InvariantViolationError);
    expect(wallet.balance.amount).toBe('100.00');
    expect(wallet.version).toBe(1);
  });

  test('rejects movements in another currency', () => {
    const { wallet } = open('100.00');
    const usd = Money.from({ amount: '1.00', currency: 'USD' });
    expect(() => wallet.credit(usd, movement())).toThrow(CurrencyMismatchError);
    expect(() => wallet.canDebit(usd)).toThrow(CurrencyMismatchError);
  });

  test('rehydrate restores state without revalidating', () => {
    const wallet = Wallet.rehydrate({
      id: 'w',
      playerId: 'p',
      currency: 'BRL',
      balance: brl('3.00'),
      version: 7,
      createdAt: at,
      updatedAt: at,
    });
    expect(wallet.version).toBe(7);
  });
});

describe('WalletLedgerEntry', () => {
  const base = {
    id: 'e',
    walletId: 'w',
    transactionId: 't',
    walletVersion: 2,
    direction: LedgerDirection.Debit,
    money: brl('10.00'),
    balanceBefore: brl('50.00'),
    balanceAfter: brl('40.00'),
    createdAt: at,
  };

  test('verifies the arithmetic on creation and is frozen', () => {
    const entry = WalletLedgerEntry.create(base);
    expect(entry.isBalanced()).toBe(true);
    expect(Object.isFrozen(entry)).toBe(true);
    expect(() => WalletLedgerEntry.create({ ...base, balanceAfter: brl('41.00') })).toThrow(
      InvariantViolationError,
    );
    expect(() =>
      WalletLedgerEntry.create({ ...base, money: brl('0.00'), balanceAfter: brl('50.00') }),
    ).toThrow(InvariantViolationError);
    expect(() =>
      WalletLedgerEntry.create({
        ...base,
        balanceBefore: brl('5.00'),
        balanceAfter: brl('5.00').subtract(brl('10.00')),
      }),
    ).toThrow(InvariantViolationError);
  });
});

describe('Wallet balance limit', () => {
  test('a credit beyond the storable range is refused before touching the balance', () => {
    const { wallet } = open('99999999999999999.00');
    expect(wallet.canCredit(brl('0.99'))).toBe(true);
    expect(wallet.canCredit(brl('1.00'))).toBe(false);
    expect(() => wallet.credit(brl('1.00'), movement())).toThrow(InvariantViolationError);
    expect(wallet.balance.amount).toBe('99999999999999999.00');
    expect(wallet.version).toBe(1);
  });
});
