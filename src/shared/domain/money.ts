import { Big } from 'big.js';
import { DomainError, DomainValidationError } from './domain-error';

const Decimal = Big();
Decimal.strict = true;

const SCALE = 2;
const ZERO = new Decimal('0');
const MAX_ABSOLUTE = new Decimal('99999999999999999.99');
const AMOUNT_PATTERN = /^(?:0|[1-9]\d{0,16})\.\d{2}$/;
const CURRENCY_PATTERN = /^[A-Z]{3}$/;

export interface MoneyProps {
  amount: string;
  currency: string;
}

export class InvalidMoneyError extends DomainValidationError {}

export class CurrencyMismatchError extends DomainError {
  readonly code = 'CURRENCY_MISMATCH';

  constructor(expected: string, actual: string) {
    super(`Currency mismatch: expected ${expected}, received ${actual}`);
  }
}

export class Money {
  private constructor(
    private readonly value: Big,
    public readonly currency: string,
  ) {}

  static from(props: MoneyProps): Money {
    if (typeof props.amount !== 'string' || !AMOUNT_PATTERN.test(props.amount)) {
      throw new InvalidMoneyError(
        'Amount must be a non-negative decimal string with exactly 2 decimal places',
      );
    }
    return new Money(new Decimal(props.amount), Money.assertCurrency(props.currency));
  }

  static zero(currency: string): Money {
    return new Money(ZERO, Money.assertCurrency(currency));
  }

  add(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.value.plus(other.value), this.currency);
  }

  subtract(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.value.minus(other.value), this.currency);
  }

  negate(): Money {
    return new Money(ZERO.minus(this.value), this.currency);
  }

  isZero(): boolean {
    return this.value.eq(ZERO);
  }

  isPositive(): boolean {
    return this.value.gt(ZERO);
  }

  isNegative(): boolean {
    return this.value.lt(ZERO);
  }

  isWithinRange(): boolean {
    return this.value.abs().lte(MAX_ABSOLUTE);
  }

  isLessThan(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.value.lt(other.value);
  }

  equals(other: Money): boolean {
    return this.currency === other.currency && this.value.eq(other.value);
  }

  get amount(): string {
    return this.value.toFixed(SCALE);
  }

  toJSON(): MoneyProps {
    return { amount: this.amount, currency: this.currency };
  }

  toString(): string {
    return `${this.amount} ${this.currency}`;
  }

  private assertSameCurrency(other: Money): void {
    if (other.currency !== this.currency) {
      throw new CurrencyMismatchError(this.currency, other.currency);
    }
  }

  private static assertCurrency(currency: string): string {
    if (typeof currency !== 'string' || !CURRENCY_PATTERN.test(currency)) {
      throw new InvalidMoneyError('Currency must be an ISO-4217 code of 3 uppercase letters');
    }
    return currency;
  }
}
