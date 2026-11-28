import { InvariantViolationError } from '../../../../shared/domain/domain-error';
import { Money } from '../../../../shared/domain/money';
import { LedgerDirection } from '../transaction/wager-transaction-kind';

export interface LedgerEntryState {
  id: string;
  walletId: string;
  transactionId: string;
  walletVersion: number;
  direction: LedgerDirection;
  money: Money;
  balanceBefore: Money;
  balanceAfter: Money;
  createdAt: Date;
}

export type CreateLedgerEntryProps = LedgerEntryState;

export class WalletLedgerEntry {
  private constructor(
    public readonly id: string,
    public readonly walletId: string,
    public readonly transactionId: string,
    public readonly walletVersion: number,
    public readonly direction: LedgerDirection,
    public readonly money: Money,
    public readonly balanceBefore: Money,
    public readonly balanceAfter: Money,
    public readonly createdAt: Date,
  ) {
    Object.freeze(this);
  }

  static create(props: CreateLedgerEntryProps): WalletLedgerEntry {
    const entry = WalletLedgerEntry.rehydrate(props);
    entry.assertAmounts();
    entry.assertSequence();
    return entry;
  }

  static rehydrate(state: LedgerEntryState): WalletLedgerEntry {
    return new WalletLedgerEntry(
      state.id,
      state.walletId,
      state.transactionId,
      state.walletVersion,
      state.direction,
      state.money,
      state.balanceBefore,
      state.balanceAfter,
      state.createdAt,
    );
  }

  isBalanced(): boolean {
    const signed = this.direction === LedgerDirection.Credit ? this.money : this.money.negate();
    return this.balanceBefore.add(signed).equals(this.balanceAfter);
  }

  private assertAmounts(): void {
    if (!this.money.isPositive()) {
      throw new InvariantViolationError('Ledger entry amount must be positive');
    }
    if (this.balanceBefore.isNegative() || this.balanceAfter.isNegative()) {
      throw new InvariantViolationError('Ledger entry balances must not be negative');
    }
  }

  private assertSequence(): void {
    if (!Number.isInteger(this.walletVersion) || this.walletVersion < 1) {
      throw new InvariantViolationError('Ledger entry wallet version must be a positive integer');
    }
    if (!this.isBalanced()) {
      throw new InvariantViolationError('Ledger entry arithmetic does not balance');
    }
  }
}
