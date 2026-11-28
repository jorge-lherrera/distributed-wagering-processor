import { MikroOrmModule } from '@mikro-orm/nestjs';
import { Module } from '@nestjs/common';
import { MessageHandlerRegistry } from './application/message-handler.registry';
import {
  EventOutbox,
  EventPublisher,
  InboxRepository,
  OutboxRepository,
} from './application/messaging.ports';
import { OutboxEventRecorder } from './application/outbox-event-recorder';
import { OutboxPublisherWorker } from './infrastructure/outbox-publisher.worker';
import {
  InboxSchema,
  MikroOrmInboxRepository,
  MikroOrmOutboxRepository,
  OutboxSchema,
} from './infrastructure/persistence/mikro-orm-messaging.repositories';
import { SqsConsumerRunner } from './infrastructure/sqs/sqs-consumer.runner';
import { SqsEventPublisher } from './infrastructure/sqs/sqs-event.publisher';

@Module({
  imports: [MikroOrmModule.forFeature([InboxSchema, OutboxSchema])],
  providers: [
    { provide: InboxRepository, useClass: MikroOrmInboxRepository },
    { provide: OutboxRepository, useClass: MikroOrmOutboxRepository },
    {
      provide: EventOutbox,
      useFactory: (outbox: OutboxRepository) => new OutboxEventRecorder(outbox),
      inject: [OutboxRepository],
    },
    { provide: EventPublisher, useClass: SqsEventPublisher },
    { provide: MessageHandlerRegistry, useValue: new MessageHandlerRegistry() },
    OutboxPublisherWorker,
    SqsConsumerRunner,
  ],
  exports: [InboxRepository, EventOutbox, MessageHandlerRegistry, OutboxPublisherWorker],
})
export class MessagingModule {}
