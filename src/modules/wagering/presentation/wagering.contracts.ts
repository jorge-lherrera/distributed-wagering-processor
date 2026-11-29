import { z } from 'zod';
import { INTERNAL_PROVIDER_ID } from '../domain/transaction/wager-transaction';
import {
  PROVIDER_WAGER_TRANSACTION_KINDS,
  WagerTransactionKind,
} from '../domain/transaction/wager-transaction-kind';

const IDENTIFIER_MAX = 128;
export const IDEMPOTENCY_KEY_MAX = IDENTIFIER_MAX * 2 + 1;

export const identifierSchema = z.string().trim().min(1).max(IDENTIFIER_MAX);

export const providerIdSchema = identifierSchema.refine((value) => value !== INTERNAL_PROVIDER_ID, {
  message: `"${INTERNAL_PROVIDER_ID}" is a reserved provider id`,
});

export const idempotencyKeySchema = z.string().trim().min(1).max(IDEMPOTENCY_KEY_MAX);

export const uuidSchema = z.uuid().transform((value) => value.toLowerCase());

export const moneySchema = z.strictObject({
  amount: z.string(),
  currency: z.string(),
});

export const wagerTransactionFieldsSchema = z.strictObject({
  providerId: providerIdSchema,
  externalTransactionId: identifierSchema,
  playerId: uuidSchema,
  walletId: uuidSchema,
  roundId: identifierSchema,
  gameId: identifierSchema,
  kind: z.enum(PROVIDER_WAGER_TRANSACTION_KINDS),
  money: moneySchema,
  referenceExternalTransactionId: identifierSchema.optional(),
});

type ReferenceFields = Pick<
  z.infer<typeof wagerTransactionFieldsSchema>,
  'kind' | 'referenceExternalTransactionId'
>;

export function withReferenceRules<S extends z.ZodType<ReferenceFields>>(schema: S): S {
  return schema.superRefine((value, context) => {
    const requiresReference =
      value.kind === WagerTransactionKind.Refund || value.kind === WagerTransactionKind.Rollback;
    if (requiresReference && value.referenceExternalTransactionId === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['referenceExternalTransactionId'],
        message: `${value.kind} requires referenceExternalTransactionId`,
      });
    }
    if (
      value.kind === WagerTransactionKind.Bet &&
      value.referenceExternalTransactionId !== undefined
    ) {
      context.addIssue({
        code: 'custom',
        path: ['referenceExternalTransactionId'],
        message: 'BET does not accept a reference',
      });
    }
  });
}

export const wagerTransactionDataSchema = withReferenceRules(wagerTransactionFieldsSchema);

export type WagerTransactionData = z.infer<typeof wagerTransactionFieldsSchema>;
