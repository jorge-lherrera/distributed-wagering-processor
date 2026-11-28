import type { ReferenceReversal } from '../domain/transaction-settlement';
import type { WagerTransaction } from '../domain/transaction/wager-transaction';
import type { WagerTransactionRepository } from './ports/wagering.ports';

export interface ResolvedReference {
  reference: WagerTransaction | undefined;
  referenceReversals: readonly ReferenceReversal[];
}

export async function lookUpReference(
  transactions: WagerTransactionRepository,
  transaction: WagerTransaction,
): Promise<ResolvedReference> {
  const reference =
    transaction.referenceExternalTransactionId === undefined
      ? undefined
      : await transactions.findByExternalId(
          transaction.providerId,
          transaction.referenceExternalTransactionId,
        );
  const referenceReversals =
    reference !== undefined && transaction.isReversal()
      ? await transactions.findReversalsOf(reference.id)
      : [];
  return { reference, referenceReversals };
}
