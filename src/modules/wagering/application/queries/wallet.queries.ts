import { InvalidRequestError, NotFoundError } from '../../../../shared/application/errors';
import type { UnitOfWork } from '../../../../shared/application/ports';
import type { MoneyProps } from '../../../../shared/domain/money';
import type {
  WageringTelemetry,
  WalletLedgerRepository,
  WalletRepository,
} from '../ports/wagering.ports';
import { type LedgerEntryView, toLedgerEntryView, toWalletView, type WalletView } from '../views';

export const LEDGER_PAGE_MAX = 100;
export const LEDGER_PAGE_DEFAULT = 50;

export interface LedgerPageView {
  walletId: string;
  entries: LedgerEntryView[];
  nextCursor: string | null;
}

export interface ReconciliationView {
  walletId: string;
  storedBalance: MoneyProps;
  calculatedBalance: MoneyProps;
  difference: MoneyProps;
  consistent: boolean;
  checkedEntries: number;
}

function encodeCursor(walletVersion: number): string {
  return Buffer.from(JSON.stringify({ v: walletVersion }), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): number {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'v' in parsed &&
      typeof parsed.v === 'number' &&
      Number.isSafeInteger(parsed.v) &&
      parsed.v > 0
    ) {
      return parsed.v;
    }
  } catch {
    throw new InvalidRequestError('INVALID_CURSOR', 'Cursor is malformed');
  }
  throw new InvalidRequestError('INVALID_CURSOR', 'Cursor is malformed');
}

export class WalletQueries {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly wallets: WalletRepository,
    private readonly ledger: WalletLedgerRepository,
    private readonly telemetry: WageringTelemetry,
  ) {}

  async getWallet(walletId: string): Promise<WalletView> {
    const wallet = await this.uow.run(() => this.wallets.findById(walletId), { readOnly: true });
    if (wallet === undefined) {
      throw new NotFoundError('WALLET_NOT_FOUND', `Wallet ${walletId} not found`);
    }
    return toWalletView(wallet);
  }

  async getLedger(
    walletId: string,
    cursor: string | undefined,
    limit: number,
  ): Promise<LedgerPageView> {
    const beforeVersion = cursor === undefined ? undefined : decodeCursor(cursor);
    const size = Math.min(Math.max(limit, 1), LEDGER_PAGE_MAX);
    return this.uow.run(
      async () => {
        const wallet = await this.wallets.findById(walletId);
        if (wallet === undefined) {
          throw new NotFoundError('WALLET_NOT_FOUND', `Wallet ${walletId} not found`);
        }
        const rows = await this.ledger.page(walletId, beforeVersion, size + 1);
        const entries = rows.slice(0, size);
        const last = entries.at(-1);
        return {
          walletId,
          entries: entries.map(toLedgerEntryView),
          nextCursor:
            rows.length > size && last !== undefined ? encodeCursor(last.walletVersion) : null,
        };
      },
      { readOnly: true },
    );
  }

  async reconcile(walletId: string): Promise<ReconciliationView> {
    const view = await this.uow.run(
      async () => {
        const wallet = await this.wallets.findById(walletId);
        if (wallet === undefined) {
          throw new NotFoundError('WALLET_NOT_FOUND', `Wallet ${walletId} not found`);
        }
        const totals = await this.ledger.totals(walletId, wallet.currency);
        const calculated = totals.credits.subtract(totals.debits);
        const difference = wallet.balance.subtract(calculated);
        return {
          walletId,
          storedBalance: wallet.balance.toJSON(),
          calculatedBalance: calculated.toJSON(),
          difference: difference.toJSON(),
          consistent: difference.isZero(),
          checkedEntries: totals.entries,
        };
      },
      { isolation: 'repeatable-read', readOnly: true },
    );
    if (!view.consistent) {
      this.telemetry.reconciliationDivergence(walletId, view.difference.amount);
    }
    return view;
  }
}
