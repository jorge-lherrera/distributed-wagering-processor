import type { InboundMessageHandler } from './messaging.ports';

export class MessageHandlerRegistry {
  private readonly handlers = new Map<string, InboundMessageHandler>();

  register(queueName: string, handler: InboundMessageHandler): void {
    if (this.handlers.has(queueName)) {
      throw new Error(`A handler is already registered for queue ${queueName}`);
    }
    this.handlers.set(queueName, handler);
  }

  entries(): [string, InboundMessageHandler][] {
    return [...this.handlers.entries()];
  }
}
