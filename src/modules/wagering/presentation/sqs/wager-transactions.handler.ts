import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { z } from 'zod';
import { ConflictError, NotFoundError } from '../../../../shared/application/errors';
import { DomainValidationError } from '../../../../shared/domain/domain-error';
import { SqsSettings } from '../../../../shared/infrastructure/sqs/sqs.module';
import { MessageHandlerRegistry } from '../../../messaging/application/message-handler.registry';
import {
  type InboundMessage,
  InboundMessageHandler,
  PermanentMessageError,
} from '../../../messaging/application/messaging.ports';
import { ProcessWagerTransactionUseCase } from '../../application/commands/process-wager-transaction.use-case';
import { computePayloadHash } from '../../application/payload-hash';
import { toWagerTransactionInput } from '../wager-input.mapper';
import {
  identifierSchema,
  wagerTransactionFieldsSchema,
  withReferenceRules,
} from '../wagering.contracts';

export const WAGER_TRANSACTION_REQUESTED = 'WagerTransactionRequested';

const messageSchema = z.strictObject({
  messageId: identifierSchema,
  type: z.literal(WAGER_TRANSACTION_REQUESTED),
  occurredAt: z.iso.datetime({ offset: true }),
  data: withReferenceRules(
    wagerTransactionFieldsSchema.extend({ idempotencyKey: identifierSchema.max(255) }),
  ),
});

@Injectable()
export class WagerTransactionsSqsHandler extends InboundMessageHandler implements OnModuleInit {
  readonly consumerName = 'wagering.wager-transactions';
  private readonly logger = new Logger(WagerTransactionsSqsHandler.name);

  constructor(
    private readonly processTransaction: ProcessWagerTransactionUseCase,
    private readonly registry: MessageHandlerRegistry,
    private readonly sqsSettings: SqsSettings,
  ) {
    super();
  }

  onModuleInit(): void {
    this.registry.register(this.sqsSettings.commandsQueue, this);
  }

  async handle(message: InboundMessage): Promise<void> {
    const parsed = this.parse(message.body);
    const { idempotencyKey, ...data } = parsed.data;
    try {
      const outcome = await this.processTransaction.execute({
        ...toWagerTransactionInput(data),
        idempotencyKey,
        correlationId: parsed.messageId,
        causationId: parsed.messageId,
        channel: 'sqs',
        inbox: {
          consumerName: this.consumerName,
          messageId: parsed.messageId,
          payloadHash: computePayloadHash({ type: parsed.type, data: parsed.data }),
        },
      });
      this.logger.log(
        {
          messageId: parsed.messageId,
          providerId: data.providerId,
          walletId: data.walletId,
          ...(outcome.type === 'result'
            ? { transactionId: outcome.result.transactionId, status: outcome.result.status }
            : { duplicate: true }),
        },
        'Wager transaction message processed',
      );
    } catch (error) {
      throw this.classify(error);
    }
  }

  private parse(body: unknown): z.infer<typeof messageSchema> {
    const parsed = messageSchema.safeParse(body);
    if (!parsed.success) {
      throw new PermanentMessageError(
        'invalid-payload',
        parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '),
      );
    }
    return parsed.data;
  }

  private classify(error: unknown): unknown {
    if (error instanceof DomainValidationError) {
      return new PermanentMessageError('invalid-payload', error.message);
    }
    if (error instanceof NotFoundError) {
      return new PermanentMessageError(error.code.toLowerCase(), error.message);
    }
    if (error instanceof ConflictError) {
      return new PermanentMessageError(error.code.toLowerCase(), error.message);
    }
    return error;
  }
}
