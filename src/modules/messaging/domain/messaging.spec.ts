import { describe, expect, test } from 'bun:test';
import { InvariantViolationError } from '../../../shared/domain/domain-error';
import { type EventContext, IntegrationEvent } from '../../../shared/domain/integration-event';
import { InboxMessage } from './inbox-message';
import { OutboxMessage } from './outbox-message';

class SampleEvent extends IntegrationEvent<{ value: string }> {
  readonly eventType = 'SampleEvent';
  readonly version = 2;

  static of(ctx: EventContext): SampleEvent {
    return new SampleEvent({ ...ctx, aggregateId: 'agg', data: { value: '1.00' } });
  }
}

const occurredAt = new Date('2026-11-27T12:00:00.000Z');

describe('OutboxMessage', () => {
  test('enqueues the serialized envelope with type and version from the event class', () => {
    const message = OutboxMessage.enqueue(
      SampleEvent.of({ eventId: 'e-1', correlationId: 'c-1', occurredAt }),
    );
    expect(message.id).toBe('e-1');
    expect(message.eventType).toBe('SampleEvent');
    expect(message.payload).toEqual({
      eventId: 'e-1',
      eventType: 'SampleEvent',
      aggregateId: 'agg',
      correlationId: 'c-1',
      occurredAt: occurredAt.toISOString(),
      version: 2,
      data: { value: '1.00' },
    });
    expect(message.isDue(occurredAt)).toBe(true);
  });

  test('retries with capped exponential backoff and publishes once', () => {
    const message = OutboxMessage.enqueue(
      SampleEvent.of({ eventId: 'e', correlationId: 'c', occurredAt }),
    );
    message.scheduleRetry(occurredAt, 'boom');
    expect(message.attempts).toBe(1);
    expect(message.nextAttemptAt?.getTime()).toBe(occurredAt.getTime() + 1_000);
    expect(message.isDue(occurredAt)).toBe(false);
    for (let index = 0; index < 10; index += 1) {
      message.scheduleRetry(occurredAt);
    }
    expect(message.nextAttemptAt?.getTime()).toBe(occurredAt.getTime() + 60_000);
    message.markPublished(occurredAt);
    expect(message.isPending()).toBe(false);
    expect(() => message.markPublished(occurredAt)).toThrow(InvariantViolationError);
  });
});

describe('InboxMessage', () => {
  test('is processed once and compares payload hashes', () => {
    const message = InboxMessage.receive({
      messageId: 'm',
      consumerName: 'c',
      payloadHash: 'h',
      receivedAt: occurredAt,
    });
    expect(message.isProcessed()).toBe(false);
    message.markProcessed(occurredAt);
    expect(message.isProcessed()).toBe(true);
    expect(() => message.markProcessed(occurredAt)).toThrow(InvariantViolationError);
    expect(message.matchesPayload('h')).toBe(true);
    expect(message.matchesPayload('x')).toBe(false);
  });
});
