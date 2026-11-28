import { Money } from '../../../shared/domain/money';
import type { WagerTransactionInput } from '../application/commands/process-wager-transaction.use-case';
import type { WagerTransactionData } from './wagering.contracts';

export function toWagerTransactionInput(data: WagerTransactionData): WagerTransactionInput {
  return {
    providerId: data.providerId,
    externalTransactionId: data.externalTransactionId,
    playerId: data.playerId,
    walletId: data.walletId,
    roundId: data.roundId,
    gameId: data.gameId,
    kind: data.kind,
    money: Money.from(data.money),
    referenceExternalTransactionId: data.referenceExternalTransactionId,
  };
}
