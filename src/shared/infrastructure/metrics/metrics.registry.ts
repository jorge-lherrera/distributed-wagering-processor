import { Counter, Gauge, Histogram, Registry } from '@prometheus-io/client';
import { Injectable } from '@nestjs/common';

@Injectable()
export class MetricsRegistry {
  readonly registry = new Registry();

  readonly transactions = new Counter({
    name: 'wagering_transactions_total',
    help: 'Wager transactions that reached a final status, by kind, status and settling channel',
    labelNames: ['kind', 'status', 'channel'] as const,
    registers: [this.registry],
  });

  readonly pendingReferences = new Counter({
    name: 'wagering_pending_references_total',
    help: 'Wager transactions parked as PENDING_REFERENCE on arrival, by kind and channel',
    labelNames: ['kind', 'channel'] as const,
    registers: [this.registry],
  });

  readonly duplicates = new Counter({
    name: 'wagering_duplicates_total',
    help: 'Duplicate deliveries detected, by deduplication layer',
    labelNames: ['layer'] as const,
    registers: [this.registry],
  });

  readonly retries = new Counter({
    name: 'wagering_retries_total',
    help: 'Retries performed, by operation and reason',
    labelNames: ['operation', 'reason'] as const,
    registers: [this.registry],
  });

  readonly dlqMessages = new Counter({
    name: 'wagering_dlq_messages_total',
    help: 'Messages moved to the dead-letter queue, by reason',
    labelNames: ['reason'] as const,
    registers: [this.registry],
  });

  readonly lockConflicts = new Counter({
    name: 'wagering_lock_conflicts_total',
    help: 'Lock conflicts (deadlock, serialization failure, lock timeout), by SQLSTATE',
    labelNames: ['sqlstate'] as const,
    registers: [this.registry],
  });

  readonly outboxLag = new Gauge({
    name: 'wagering_outbox_lag_seconds',
    help: 'Age of the oldest unpublished outbox message',
    registers: [this.registry],
  });

  readonly outboxPending = new Gauge({
    name: 'wagering_outbox_pending_messages',
    help: 'Unpublished outbox messages',
    registers: [this.registry],
  });

  readonly outboxPublished = new Counter({
    name: 'wagering_outbox_published_total',
    help: 'Outbox messages published to the broker',
    registers: [this.registry],
  });

  readonly processingDuration = new Histogram({
    name: 'wagering_processing_duration_seconds',
    help: 'Wager transaction processing latency, by channel and kind',
    labelNames: ['channel', 'kind'] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers: [this.registry],
  });

  readonly reconciliationDivergences = new Counter({
    name: 'wagering_reconciliation_divergences_total',
    help: 'Reconciliations where the stored balance differs from the ledger',
    registers: [this.registry],
  });

  readonly rejections = new Counter({
    name: 'wagering_rejections_total',
    help: 'Business rejections, by failure code',
    labelNames: ['failure_code'] as const,
    registers: [this.registry],
  });
}
