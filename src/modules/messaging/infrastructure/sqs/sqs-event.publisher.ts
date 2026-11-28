import { SendMessageBatchCommand, SQSClient } from '@aws-sdk/client-sqs';
import { Injectable } from '@nestjs/common';
import { QueueUrls, SqsSettings } from '../../../../shared/infrastructure/sqs/sqs.module';
import { EventPublisher, type PublishResult } from '../../application/messaging.ports';
import type { OutboxMessage } from '../../domain/outbox-message';

@Injectable()
export class SqsEventPublisher extends EventPublisher {
  constructor(
    private readonly sqs: SQSClient,
    private readonly urls: QueueUrls,
    private readonly settings: SqsSettings,
  ) {
    super();
  }

  async publish(messages: readonly OutboxMessage[]): Promise<PublishResult> {
    if (messages.length === 0) {
      return { published: [], failed: [] };
    }
    try {
      const queueUrl = await this.urls.resolve(this.settings.eventsQueue);
      const output = await this.sqs.send(
        new SendMessageBatchCommand({
          QueueUrl: queueUrl,
          Entries: messages.map((message, index) => ({
            Id: String(index),
            MessageBody: JSON.stringify(message.payload),
            MessageGroupId: message.aggregateId,
            MessageDeduplicationId: message.id,
            MessageAttributes: {
              eventType: { DataType: 'String', StringValue: message.eventType },
              eventVersion: { DataType: 'Number', StringValue: String(message.eventVersion) },
            },
          })),
        }),
      );
      const byIndex = (id: string | undefined): OutboxMessage | undefined =>
        id === undefined ? undefined : messages[Number(id)];
      return {
        published: (output.Successful ?? [])
          .map((entry) => byIndex(entry.Id)?.id)
          .filter((id): id is string => id !== undefined),
        failed: (output.Failed ?? []).flatMap((entry) => {
          const message = byIndex(entry.Id);
          return message === undefined
            ? []
            : [{ id: message.id, error: `${entry.Code ?? 'Error'}: ${entry.Message ?? ''}` }];
        }),
      };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return {
        published: [],
        failed: messages.map((message) => ({ id: message.id, error: reason })),
      };
    }
  }
}
