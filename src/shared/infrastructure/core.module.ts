import { type DynamicModule, Global, Injectable, Logger, Module } from '@nestjs/common';
import type { Env, Worker } from '../../config/env';
import { Clock, FaultInjector, IdGenerator, UnitOfWork } from '../application/ports';
import { DatabaseMetrics } from './database/database-metrics';
import { MikroOrmUnitOfWork } from './database/mikro-orm-unit-of-work';

export class SystemClock extends Clock {
  now(): Date {
    return new Date();
  }
}

export class UuidV7Generator extends IdGenerator {
  next(): string {
    return Bun.randomUUIDv7();
  }
}

const CRASH_EXIT_CODE = 137;

export class ProcessFaultInjector extends FaultInjector {
  private readonly logger = new Logger('FaultInjector');

  constructor(private readonly points: ReadonlySet<string>) {
    super();
  }

  hit(point: string): void {
    if (this.points.has(point)) {
      this.logger.warn({ point }, 'Injected crash');
      process.exit(CRASH_EXIT_CODE);
    }
  }

  fail(point: string): void {
    if (this.points.has(point)) {
      throw new Error(`Injected failure at ${point}`);
    }
  }
}

@Injectable()
export class RuntimeSettings {
  readonly instanceId: string;
  readonly workers: ReadonlySet<Worker>;
  readonly outboxPollIntervalMs: number;
  readonly outboxBatchSize: number;
  readonly pendingReferencePollIntervalMs: number;
  readonly pendingReferenceTtlMs: number;
  readonly pendingReferenceBaseDelayMs: number;
  readonly pendingReferenceMaxDelayMs: number;
  readonly shutdownTimeoutMs: number;

  constructor(env: Env) {
    this.instanceId = env.INSTANCE_ID;
    this.workers = new Set(env.APP_WORKERS);
    this.outboxPollIntervalMs = env.OUTBOX_POLL_INTERVAL_MS;
    this.outboxBatchSize = env.OUTBOX_BATCH_SIZE;
    this.pendingReferencePollIntervalMs = env.PENDING_REFERENCE_POLL_INTERVAL_MS;
    this.pendingReferenceTtlMs = env.PENDING_REFERENCE_TTL_MS;
    this.pendingReferenceBaseDelayMs = env.PENDING_REFERENCE_BASE_DELAY_MS;
    this.pendingReferenceMaxDelayMs = env.PENDING_REFERENCE_MAX_DELAY_MS;
    this.shutdownTimeoutMs = env.SHUTDOWN_TIMEOUT_MS;
  }

  runs(worker: Worker): boolean {
    return this.workers.has(worker);
  }
}

@Global()
@Module({})
export class CoreModule {
  static forRoot(env: Env): DynamicModule {
    return {
      module: CoreModule,
      providers: [
        { provide: RuntimeSettings, useValue: new RuntimeSettings(env) },
        { provide: Clock, useClass: SystemClock },
        { provide: IdGenerator, useClass: UuidV7Generator },
        {
          provide: FaultInjector,
          useValue: new ProcessFaultInjector(new Set(env.FAULT_INJECTION ? env.FAULT_POINTS : [])),
        },
        DatabaseMetrics,
        { provide: UnitOfWork, useClass: MikroOrmUnitOfWork },
      ],
      exports: [RuntimeSettings, Clock, IdGenerator, FaultInjector, DatabaseMetrics, UnitOfWork],
    };
  }
}
