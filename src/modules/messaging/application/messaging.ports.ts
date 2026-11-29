import type { IntegrationEvent } from '../../../shared/domain/integration-event';
import type { OutboxMessage } from '../domain/outbox-message';

export type InboxRegistration = 'registered' | 'duplicate' | 'payload-conflict';

export interface InboxReceipt {
  consumerName: string;
  messageId: string;
  payloadHash: string;
}

export abstract class InboxRepository {
  abstract register(receipt: InboxReceipt, at: Date): Promise<InboxRegistration>;
}

export abstract class DeliveryFailureRepository {
  abstract recordFailure(consumerName: string, messageId: string, at: Date): Promise<number>;
}

export abstract class OutboxRepository {
  abstract add(messages: readonly OutboxMessage[]): Promise<void>;
  abstract claimDue(now: Date, limit: number): Promise<OutboxMessage[]>;
  abstract save(messages: readonly OutboxMessage[]): Promise<void>;
  abstract pendingStats(now: Date): Promise<{ pending: number; lagSeconds: number }>;
}

export abstract class EventOutbox {
  abstract record(events: readonly IntegrationEvent<unknown>[]): Promise<void>;
}

export interface PublishResult {
  published: string[];
  failed: { id: string; error: string }[];
}

export abstract class EventPublisher {
  abstract publish(messages: readonly OutboxMessage[]): Promise<PublishResult>;
}

export interface InboundMessage {
  messageId: string;
  body: unknown;
  receiveCount: number;
}

export class PermanentMessageError extends Error {
  constructor(
    readonly reason: string,
    message: string,
  ) {
    super(message);
    this.name = 'PermanentMessageError';
  }
}

export abstract class InboundMessageHandler {
  abstract readonly consumerName: string;
  abstract handle(message: InboundMessage): Promise<void>;
}
