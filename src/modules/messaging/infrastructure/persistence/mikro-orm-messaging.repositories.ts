import { EntitySchema } from '@mikro-orm/core';
import { EntityManager } from '@mikro-orm/postgresql';
import { toJsonRecord } from '../../../../shared/domain/integration-event';
import { Injectable } from '@nestjs/common';
import {
  toDate,
  toNumber,
  toOptional,
  toOptionalDate,
} from '../../../../shared/infrastructure/database/sql-values';
import {
  DeliveryFailureRepository,
  type InboxReceipt,
  type InboxRegistration,
  InboxRepository,
  OutboxRepository,
} from '../../application/messaging.ports';
import { InboxMessage } from '../../domain/inbox-message';
import { OutboxMessage } from '../../domain/outbox-message';

export interface InboxRecord {
  consumerName: string;
  messageId: string;
  payloadHash: string;
  receivedAt: Date;
  processedAt: Date | null;
}

export interface OutboxRecord {
  id: string;
  aggregateId: string;
  eventType: string;
  eventVersion: number;
  payload: Record<string, unknown>;
  occurredAt: Date;
  attempts: number;
  nextAttemptAt: Date | null;
  publishedAt: Date | null;
  lastError: string | null;
}

const timestamp = { type: 'datetime', columnType: 'timestamptz' } as const;

export const InboxSchema = new EntitySchema<InboxRecord>({
  name: 'InboxRecord',
  tableName: 'inbox_messages',
  properties: {
    consumerName: { type: 'text', primary: true },
    messageId: { type: 'text', primary: true },
    payloadHash: { type: 'text' },
    receivedAt: timestamp,
    processedAt: { ...timestamp, nullable: true },
  },
});

export const OutboxSchema = new EntitySchema<OutboxRecord>({
  name: 'OutboxRecord',
  tableName: 'outbox_messages',
  properties: {
    id: { type: 'uuid', primary: true },
    aggregateId: { type: 'uuid' },
    eventType: { type: 'text' },
    eventVersion: { type: 'integer' },
    payload: { type: 'json', columnType: 'jsonb' },
    occurredAt: timestamp,
    attempts: { type: 'integer' },
    nextAttemptAt: { ...timestamp, nullable: true },
    publishedAt: { ...timestamp, nullable: true },
    lastError: { type: 'text', nullable: true },
  },
});

interface OutboxRow {
  id: string;
  aggregate_id: string;
  event_type: string;
  event_version: number;
  payload: Record<string, unknown> | string;
  occurred_at: Date | string;
  attempts: number;
  next_attempt_at: Date | string | null;
  published_at: Date | string | null;
  last_error: string | null;
}

@Injectable()
export class MikroOrmInboxRepository extends InboxRepository {
  constructor(private readonly em: EntityManager) {
    super();
  }

  async register(receipt: InboxReceipt, at: Date): Promise<InboxRegistration> {
    const message = InboxMessage.receive({ ...receipt, receivedAt: at });
    message.markProcessed(at);
    const inserted = await this.em.execute<{ message_id: string }[]>(
      `INSERT INTO inbox_messages (consumer_name, message_id, payload_hash, received_at, processed_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (consumer_name, message_id) DO NOTHING
       RETURNING message_id`,
      [message.consumerName, message.messageId, message.payloadHash, message.receivedAt, at],
    );
    if (inserted.length === 1) {
      return 'registered';
    }
    const existing = await this.em.findOne(
      InboxSchema,
      { consumerName: receipt.consumerName, messageId: receipt.messageId },
      { disableIdentityMap: true },
    );
    if (existing === null) {
      return 'duplicate';
    }
    const stored = InboxMessage.rehydrate({
      consumerName: existing.consumerName,
      messageId: existing.messageId,
      payloadHash: existing.payloadHash,
      receivedAt: toDate(existing.receivedAt),
      processedAt: toOptionalDate(existing.processedAt),
    });
    return stored.matchesPayload(receipt.payloadHash) ? 'duplicate' : 'payload-conflict';
  }
}

@Injectable()
export class MikroOrmDeliveryFailureRepository extends DeliveryFailureRepository {
  constructor(private readonly em: EntityManager) {
    super();
  }

  async recordFailure(consumerName: string, messageId: string, at: Date): Promise<number> {
    const [row] = await this.em.execute<{ failures: number | string }[]>(
      `INSERT INTO message_delivery_failures (consumer_name, message_id, failures, last_failure_at)
       VALUES (?, ?, 1, ?)
       ON CONFLICT (consumer_name, message_id)
       DO UPDATE SET failures = message_delivery_failures.failures + 1,
                     last_failure_at = EXCLUDED.last_failure_at
       RETURNING failures`,
      [consumerName, messageId, at],
    );
    return toNumber(row?.failures ?? 1);
  }
}

@Injectable()
export class MikroOrmOutboxRepository extends OutboxRepository {
  constructor(private readonly em: EntityManager) {
    super();
  }

  async add(messages: readonly OutboxMessage[]): Promise<void> {
    if (messages.length === 0) {
      return;
    }
    await this.em.insertMany(
      OutboxSchema,
      messages.map((message) => ({
        id: message.id,
        aggregateId: message.aggregateId,
        eventType: message.eventType,
        eventVersion: message.eventVersion,
        payload: { ...message.payload },
        occurredAt: message.occurredAt,
        attempts: message.attempts,
        nextAttemptAt: message.nextAttemptAt ?? message.occurredAt,
        publishedAt: message.publishedAt ?? null,
        lastError: message.lastError ?? null,
      })),
    );
  }

  async claimDue(now: Date, limit: number): Promise<OutboxMessage[]> {
    const rows = await this.em.execute<OutboxRow[]>(
      `SELECT o.id, o.aggregate_id, o.event_type, o.event_version, o.payload, o.occurred_at,
              o.attempts, o.next_attempt_at, o.published_at, o.last_error
       FROM outbox_messages o
       WHERE o.published_at IS NULL
         AND o.next_attempt_at <= ?
         AND NOT EXISTS (
           SELECT 1 FROM outbox_messages earlier
           WHERE earlier.aggregate_id = o.aggregate_id
             AND earlier.published_at IS NULL
             AND earlier.position < o.position
         )
       ORDER BY o.position
       LIMIT ?
       FOR UPDATE OF o SKIP LOCKED`,
      [now, limit],
    );
    return rows.map((row) =>
      OutboxMessage.rehydrate({
        id: row.id,
        aggregateId: row.aggregate_id,
        eventType: row.event_type,
        eventVersion: toNumber(row.event_version),
        payload: toJsonRecord(row.payload),
        occurredAt: toDate(row.occurred_at),
        attempts: toNumber(row.attempts),
        nextAttemptAt: toOptionalDate(row.next_attempt_at),
        publishedAt: toOptionalDate(row.published_at),
        lastError: toOptional(row.last_error),
      }),
    );
  }

  async save(messages: readonly OutboxMessage[]): Promise<void> {
    if (messages.length === 0) {
      return;
    }
    const rows = messages
      .map(
        () =>
          '(CAST(? AS uuid), CAST(? AS integer), CAST(? AS timestamptz), CAST(? AS timestamptz), CAST(? AS text))',
      )
      .join(', ');
    await this.em.execute(
      `UPDATE outbox_messages AS o
       SET attempts = v.attempts,
           next_attempt_at = v.next_attempt_at,
           published_at = v.published_at,
           last_error = v.last_error
       FROM (VALUES ${rows}) AS v (id, attempts, next_attempt_at, published_at, last_error)
       WHERE o.id = v.id`,
      messages.flatMap((message) => [
        message.id,
        message.attempts,
        message.nextAttemptAt ?? null,
        message.publishedAt ?? null,
        message.lastError ?? null,
      ]),
    );
  }

  async pendingStats(now: Date): Promise<{ pending: number; lagSeconds: number }> {
    const [row] = await this.em.execute<{ pending: string; oldest: Date | string | null }[]>(
      `SELECT COUNT(*)::text AS pending, MIN(occurred_at) AS oldest
       FROM outbox_messages WHERE published_at IS NULL`,
    );
    const oldest = toOptionalDate(row?.oldest);
    return {
      pending: Number(row?.pending ?? 0),
      lagSeconds: oldest === undefined ? 0 : Math.max(0, (now.getTime() - oldest.getTime()) / 1000),
    };
  }
}
