import type { IntegrationEvent } from '../../../shared/domain/integration-event';
import { OutboxMessage } from '../domain/outbox-message';
import { EventOutbox, type OutboxRepository } from './messaging.ports';

export class OutboxEventRecorder extends EventOutbox {
  constructor(private readonly outbox: OutboxRepository) {
    super();
  }

  async record(events: readonly IntegrationEvent<unknown>[]): Promise<void> {
    if (events.length === 0) {
      return;
    }
    await this.outbox.add(events.map((event) => OutboxMessage.enqueue(event)));
  }
}
