import { InvariantViolationError } from '../../../../shared/domain/domain-error';
import { CurrencyMismatchError, Money } from '../../../../shared/domain/money';
import { LedgerDirection } from '../transaction/wager-transaction-kind';
import { WalletLedgerEntry } from './wallet-ledger-entry';

export interface WalletState {
  id: string;
  playerId: string;
  currency: string;
  balance: Money;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface OpenWalletProps {
  id: string;
  playerId: string;
  initialBalance: Money;
  openingTransactionId: string;
  openingEntryId: string;
  at: Date;
}

export interface OpenedWallet {
  wallet: Wallet;
  openingEntry: WalletLedgerEntry | undefined;
}

export interface BalanceMovement {
  entryId: string;
  transactionId: string;
  at: Date;
}

const INITIAL_VERSION = 1;

export class Wallet {
  private constructor(
    public readonly id: string,
    public readonly playerId: string,
    public readonly currency: string,
    private _balance: Money,
    private _version: number,
    public readonly createdAt: Date,
    private _updatedAt: Date,
  ) {}

  static open(props: OpenWalletProps): OpenedWallet {
    if (props.initialBalance.isNegative()) {
      throw new InvariantViolationError('Initial balance must not be negative');
    }
    const wallet = new Wallet(
      props.id,
      props.playerId,
      props.initialBalance.currency,
      props.initialBalance,
      INITIAL_VERSION,
      props.at,
      props.at,
    );
    const openingEntry = props.initialBalance.isPositive()
      ? WalletLedgerEntry.create({
          id: props.openingEntryId,
          walletId: wallet.id,
          transactionId: props.openingTransactionId,
          walletVersion: INITIAL_VERSION,
          direction: LedgerDirection.Credit,
          money: props.initialBalance,
          balanceBefore: Money.zero(wallet.currency),
          balanceAfter: props.initialBalance,
          createdAt: props.at,
        })
      : undefined;
    return { wallet, openingEntry };
  }

  static rehydrate(state: WalletState): Wallet {
    return new Wallet(
      state.id,
      state.playerId,
      state.currency,
      state.balance,
      state.version,
      state.createdAt,
      state.updatedAt,
    );
  }

  get balance(): Money {
    return this._balance;
  }

  get version(): number {
    return this._version;
  }

  get updatedAt(): Date {
    return this._updatedAt;
  }

  canDebit(money: Money): boolean {
    this.assertSameCurrency(money);
    return !this._balance.isLessThan(money);
  }

  debit(money: Money, movement: BalanceMovement): WalletLedgerEntry {
    if (!this.canDebit(money)) {
      throw new InvariantViolationError('Debit would make the wallet balance negative');
    }
    return this.apply(LedgerDirection.Debit, money, movement);
  }

  canCredit(money: Money): boolean {
    this.assertSameCurrency(money);
    return this._balance.add(money).isWithinRange();
  }

  credit(money: Money, movement: BalanceMovement): WalletLedgerEntry {
    if (!this.canCredit(money)) {
      throw new InvariantViolationError('Credit would exceed the maximum representable balance');
    }
    return this.apply(LedgerDirection.Credit, money, movement);
  }

  move(direction: LedgerDirection, money: Money, movement: BalanceMovement): WalletLedgerEntry {
    return direction === LedgerDirection.Debit
      ? this.debit(money, movement)
      : this.credit(money, movement);
  }

  private apply(
    direction: LedgerDirection,
    money: Money,
    movement: BalanceMovement,
  ): WalletLedgerEntry {
    const balanceBefore = this._balance;
    const balanceAfter =
      direction === LedgerDirection.Credit
        ? balanceBefore.add(money)
        : balanceBefore.subtract(money);
    const entry = WalletLedgerEntry.create({
      id: movement.entryId,
      walletId: this.id,
      transactionId: movement.transactionId,
      walletVersion: this._version + 1,
      direction,
      money,
      balanceBefore,
      balanceAfter,
      createdAt: movement.at,
    });
    this._balance = balanceAfter;
    this._version = entry.walletVersion;
    this._updatedAt = movement.at;
    return entry;
  }

  private assertSameCurrency(money: Money): void {
    if (money.currency !== this.currency) {
      throw new CurrencyMismatchError(this.currency, money.currency);
    }
  }
}
