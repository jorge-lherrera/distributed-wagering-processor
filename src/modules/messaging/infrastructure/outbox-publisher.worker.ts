import {
  type BeforeApplicationShutdown,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { Clock, FaultInjector, UnitOfWork } from '../../../shared/application/ports';
import { RuntimeSettings } from '../../../shared/infrastructure/core.module';
import { MetricsRegistry } from '../../../shared/infrastructure/metrics/metrics.registry';
import { WorkerLoop } from '../../../shared/infrastructure/worker-loop';
import { EventPublisher, OutboxRepository } from '../application/messaging.ports';
import type { OutboxMessage } from '../domain/outbox-message';

const ERROR_DELAY_MS = 1_000;
const STATS_INTERVAL_MS = 1_000;
const NOT_ACKNOWLEDGED = 'not acknowledged by broker';

function recordAttempt(
  message: OutboxMessage,
  now: Date,
  published: ReadonlySet<string>,
  failures: ReadonlyMap<string, string>,
): void {
  if (published.has(message.id)) {
    message.markPublished(now);
    return;
  }
  message.scheduleRetry(now, failures.get(message.id) ?? NOT_ACKNOWLEDGED);
}

@Injectable()
export class OutboxPublisherWorker implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger(OutboxPublisherWorker.name);
  private readonly loop: WorkerLoop;
  private lastStatsAt = 0;

  constructor(
    private readonly uow: UnitOfWork,
    private readonly outbox: OutboxRepository,
    private readonly publisher: EventPublisher,
    private readonly clock: Clock,
    private readonly faults: FaultInjector,
    private readonly metrics: MetricsRegistry,
    private readonly settings: RuntimeSettings,
  ) {
    this.loop = new WorkerLoop({
      name: 'OutboxPublisher',
      idleDelayMs: settings.outboxPollIntervalMs,
      errorDelayMs: ERROR_DELAY_MS,
      tick: () => this.tick(),
    });
  }

  onApplicationBootstrap(): void {
    if (this.settings.runs('outbox')) {
      this.loop.start();
    }
  }

  async beforeApplicationShutdown(): Promise<void> {
    await this.loop.stop(this.settings.shutdownTimeoutMs);
  }

  async publishBatch(): Promise<number> {
    return this.uow.run(async () => {
      const now = this.clock.now();
      const claimed = await this.outbox.claimDue(now, this.settings.outboxBatchSize);
      if (claimed.length === 0) {
        return 0;
      }
      const result = await this.publisher.publish(claimed);
      this.faults.hit('outbox:after-publish-before-mark');
      const published = new Set(result.published);
      const failures = new Map(result.failed.map((failure) => [failure.id, failure.error]));
      for (const message of claimed) {
        recordAttempt(message, now, published, failures);
      }
      await this.outbox.save(claimed);
      this.reportPublication(published.size, failures.size);
      return published.size;
    });
  }

  private reportPublication(publishedCount: number, failedCount: number): void {
    this.metrics.outboxPublished.inc(publishedCount);
    if (failedCount === 0) {
      return;
    }
    this.metrics.retries.inc({ operation: 'outbox-publish', reason: 'broker-error' }, failedCount);
    this.logger.warn({ failed: failedCount }, 'Outbox publication failed, retry scheduled');
  }

  private async tick(): Promise<boolean> {
    await this.refreshStats();
    return (await this.publishBatch()) > 0;
  }

  private async refreshStats(): Promise<void> {
    const now = this.clock.now();
    if (now.getTime() - this.lastStatsAt < STATS_INTERVAL_MS) {
      return;
    }
    this.lastStatsAt = now.getTime();
    const stats = await this.uow.run(() => this.outbox.pendingStats(now), { readOnly: true });
    this.metrics.outboxPending.set(stats.pending);
    this.metrics.outboxLag.set(stats.lagSeconds);
  }
}
