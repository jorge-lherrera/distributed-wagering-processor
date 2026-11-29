import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  type Message,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import {
  type BeforeApplicationShutdown,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { Clock, FaultInjector, UnitOfWork } from '../../../../shared/application/ports';
import { RuntimeSettings } from '../../../../shared/infrastructure/core.module';
import { MetricsRegistry } from '../../../../shared/infrastructure/metrics/metrics.registry';
import { QueueUrls, SqsSettings } from '../../../../shared/infrastructure/sqs/sqs.module';
import { sleepUnlessAborted } from '../../../../shared/infrastructure/worker-loop';
import { MessageHandlerRegistry } from '../../application/message-handler.registry';
import {
  DeliveryFailureRepository,
  type InboundMessageHandler,
  PermanentMessageError,
} from '../../application/messaging.ports';

const MAX_BATCH = 10;
const RECEIVE_ERROR_DELAY_MS = 1_000;
const LOOP_ERROR_DELAY_MS = 1_000;
const MAX_VISIBILITY_BACKOFF_SECONDS = 60;

type Disposition = 'acked' | 'retry' | 'dead-lettered' | 'released';

interface ConsumerTarget {
  queueName: string;
  handler: InboundMessageHandler;
}

interface ReceivedBatch {
  queueUrl: string;
  messages: readonly Message[];
}

const EMPTY_BATCH: ReceivedBatch = { queueUrl: '', messages: [] };

@Injectable()
export class SqsConsumerRunner implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger(SqsConsumerRunner.name);
  private readonly controller = new AbortController();
  private loops: Promise<void>[] = [];
  private releasedMessages = 0;

  constructor(
    private readonly sqs: SQSClient,
    private readonly urls: QueueUrls,
    private readonly sqsSettings: SqsSettings,
    private readonly registry: MessageHandlerRegistry,
    private readonly deliveryFailures: DeliveryFailureRepository,
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
    private readonly faults: FaultInjector,
    private readonly metrics: MetricsRegistry,
    private readonly settings: RuntimeSettings,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.settings.runs('consumer')) {
      return;
    }
    const slots = Array.from({ length: this.sqsSettings.consumerConcurrency });
    this.loops = this.registry
      .entries()
      .flatMap(([queueName, handler]) => slots.map(() => this.consume({ queueName, handler })));
  }

  async beforeApplicationShutdown(): Promise<void> {
    if (this.loops.length === 0) {
      return;
    }
    this.controller.abort();
    this.logger.log('SQS consumer draining: in-flight messages finish, the rest are released');
    const drained = await Promise.race([
      Promise.all(this.loops).then(() => true),
      Bun.sleep(this.settings.shutdownTimeoutMs).then(() => false),
    ]);
    this.logger.log(
      { drained, releasedMessages: this.releasedMessages },
      drained
        ? 'SQS consumer stopped'
        : 'SQS consumer stop timed out; unfinished messages reappear after their visibility timeout',
    );
  }

  private async consume(target: ConsumerTarget): Promise<void> {
    const { signal } = this.controller;
    while (!signal.aborted) {
      try {
        await this.processBatch(target, await this.receive(target, signal));
      } catch (error) {
        this.logger.error(
          { queue: target.queueName, err: error instanceof Error ? error : undefined },
          'Consumer iteration failed; the loop keeps running',
        );
        await sleepUnlessAborted(LOOP_ERROR_DELAY_MS, signal);
      }
    }
  }

  private async receive(target: ConsumerTarget, signal: AbortSignal): Promise<ReceivedBatch> {
    try {
      const queueUrl = await this.urls.resolve(target.queueName);
      const output = await this.sqs.send(
        new ReceiveMessageCommand({
          QueueUrl: queueUrl,
          MaxNumberOfMessages: MAX_BATCH,
          WaitTimeSeconds: this.sqsSettings.waitTimeSeconds,
          VisibilityTimeout: this.sqsSettings.visibilityTimeoutSeconds,
          MessageSystemAttributeNames: ['ApproximateReceiveCount', 'MessageGroupId'],
        }),
      );
      return { queueUrl, messages: output.Messages ?? [] };
    } catch (error) {
      this.logReceiveFailure(target, error, signal);
      await sleepUnlessAborted(RECEIVE_ERROR_DELAY_MS, signal);
      return EMPTY_BATCH;
    }
  }

  private logReceiveFailure(target: ConsumerTarget, error: unknown, signal: AbortSignal): void {
    if (signal.aborted) {
      return;
    }
    this.logger.warn(
      { queue: target.queueName, err: error instanceof Error ? error : undefined },
      'Receive failed',
    );
  }

  private async processBatch(target: ConsumerTarget, batch: ReceivedBatch): Promise<void> {
    const blockedGroups = new Set<string>();
    for (const message of batch.messages) {
      await this.processInGroupOrder(target, batch.queueUrl, message, blockedGroups);
    }
  }

  private async processInGroupOrder(
    target: ConsumerTarget,
    queueUrl: string,
    message: Message,
    blockedGroups: Set<string>,
  ): Promise<void> {
    const group = message.Attributes?.MessageGroupId;
    if (this.controller.signal.aborted || (group !== undefined && blockedGroups.has(group))) {
      await this.changeVisibility(queueUrl, message, 0);
      this.releasedMessages += 1;
      return;
    }
    const disposition = await this.process(target, queueUrl, message);
    if (disposition === 'retry' && group !== undefined) {
      blockedGroups.add(group);
    }
  }

  private async process(
    target: ConsumerTarget,
    queueUrl: string,
    message: Message,
  ): Promise<Disposition> {
    const receiveCount = Number(message.Attributes?.ApproximateReceiveCount ?? '1');
    let body: unknown;
    try {
      body = JSON.parse(message.Body ?? '');
    } catch {
      return this.deadLetter(target, queueUrl, message, 'invalid-json');
    }
    const messageId =
      typeof body === 'object' &&
      body !== null &&
      'messageId' in body &&
      typeof body.messageId === 'string'
        ? body.messageId
        : undefined;
    if (messageId === undefined || messageId.length === 0) {
      return this.deadLetter(target, queueUrl, message, 'missing-message-id');
    }
    try {
      await target.handler.handle({ messageId, body, receiveCount });
    } catch (error) {
      if (error instanceof PermanentMessageError) {
        return this.deadLetter(target, queueUrl, message, error.reason, messageId);
      }
      return this.retryOrDeadLetter(target, queueUrl, message, messageId, error);
    }
    this.faults.hit('consumer:after-commit-before-ack');
    await this.acknowledge(queueUrl, message, messageId);
    return 'acked';
  }

  private async retryOrDeadLetter(
    target: ConsumerTarget,
    queueUrl: string,
    message: Message,
    messageId: string,
    error: unknown,
  ): Promise<Disposition> {
    const failures = await this.countFailure(target, messageId);
    if (failures !== undefined && failures >= this.sqsSettings.maxAttempts) {
      return this.deadLetter(target, queueUrl, message, 'max-attempts-exceeded', messageId);
    }
    const attempt = failures ?? Number(message.Attributes?.ApproximateReceiveCount ?? '1');
    const delay = Math.min(2 ** attempt, MAX_VISIBILITY_BACKOFF_SECONDS);
    this.metrics.retries.inc({ operation: 'sqs-message', reason: 'transient-error' });
    this.logger.warn(
      {
        correlationId: messageId,
        messageId,
        failures,
        retryInSeconds: delay,
        err: error instanceof Error ? error : undefined,
      },
      'Transient failure, message will be redelivered',
    );
    await this.changeVisibility(queueUrl, message, delay);
    return 'retry';
  }

  private async countFailure(
    target: ConsumerTarget,
    messageId: string,
  ): Promise<number | undefined> {
    try {
      return await this.uow.run(() =>
        this.deliveryFailures.recordFailure(
          target.handler.consumerName,
          messageId,
          this.clock.now(),
        ),
      );
    } catch (error) {
      this.logger.warn(
        { messageId, err: error instanceof Error ? error : undefined },
        'Could not record the delivery failure; this attempt does not count towards the limit',
      );
      return undefined;
    }
  }

  private async acknowledge(queueUrl: string, message: Message, messageId: string): Promise<void> {
    try {
      this.faults.fail('consumer:ack');
      await this.delete(queueUrl, message);
    } catch (error) {
      this.metrics.retries.inc({ operation: 'sqs-ack', reason: 'ack-failed' });
      this.logger.warn(
        { correlationId: messageId, messageId, err: error instanceof Error ? error : undefined },
        'Ack failed after commit; the redelivery will be absorbed by the inbox',
      );
    }
  }

  private async deadLetter(
    target: ConsumerTarget,
    queueUrl: string,
    message: Message,
    reason: string,
    messageId?: string,
  ): Promise<Disposition> {
    try {
      const dlqUrl = await this.urls.resolve(this.sqsSettings.commandsDlq);
      await this.sqs.send(
        new SendMessageCommand({
          QueueUrl: dlqUrl,
          MessageBody: message.Body ?? '',
          MessageGroupId: message.Attributes?.MessageGroupId ?? 'dead-letter',
          MessageDeduplicationId: message.MessageId,
          MessageAttributes: {
            deadLetterReason: { DataType: 'String', StringValue: reason },
            sourceQueue: { DataType: 'String', StringValue: target.queueName },
          },
        }),
      );
      await this.delete(queueUrl, message);
    } catch (error) {
      this.logger.error(
        { messageId, reason, err: error instanceof Error ? error : undefined },
        'Could not move message to the dead-letter queue; it will be redelivered',
      );
      return 'retry';
    }
    this.metrics.dlqMessages.inc({ reason });
    this.logger.warn({ messageId, reason }, 'Message moved to the dead-letter queue');
    return 'dead-lettered';
  }

  private async delete(queueUrl: string, message: Message): Promise<void> {
    await this.sqs.send(
      new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: message.ReceiptHandle }),
    );
  }

  private async changeVisibility(
    queueUrl: string,
    message: Message,
    seconds: number,
  ): Promise<void> {
    try {
      await this.sqs.send(
        new ChangeMessageVisibilityCommand({
          QueueUrl: queueUrl,
          ReceiptHandle: message.ReceiptHandle,
          VisibilityTimeout: seconds,
        }),
      );
    } catch (error) {
      this.logger.warn(
        { err: error instanceof Error ? error : undefined },
        'Could not change message visibility; it will reappear after the visibility timeout',
      );
    }
  }
}
