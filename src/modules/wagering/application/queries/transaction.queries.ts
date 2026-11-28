import { NotFoundError } from '../../../../shared/application/errors';
import type { UnitOfWork } from '../../../../shared/application/ports';
import type { WagerTransaction } from '../../domain/transaction/wager-transaction';
import type { WagerTransactionRepository } from '../ports/wagering.ports';
import { type TransactionView, toTransactionView } from '../views';

export class TransactionQueries {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly transactions: WagerTransactionRepository,
  ) {}

  async getById(transactionId: string): Promise<TransactionView> {
    return this.found(
      await this.uow.run(() => this.transactions.findById(transactionId), { readOnly: true }),
      `Transaction ${transactionId} not found`,
    );
  }

  async getByExternalId(
    providerId: string,
    externalTransactionId: string,
  ): Promise<TransactionView> {
    return this.found(
      await this.uow.run(
        () => this.transactions.findByExternalId(providerId, externalTransactionId),
        { readOnly: true },
      ),
      `Transaction ${externalTransactionId} of provider ${providerId} not found`,
    );
  }

  private found(transaction: WagerTransaction | undefined, message: string): TransactionView {
    if (transaction === undefined) {
      throw new NotFoundError('TRANSACTION_NOT_FOUND', message);
    }
    return toTransactionView(transaction);
  }
}
