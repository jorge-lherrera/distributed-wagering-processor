import { Injectable } from '@nestjs/common';
import { MetricsRegistry } from '../metrics/metrics.registry';

@Injectable()
export class DatabaseMetrics {
  constructor(private readonly registry: MetricsRegistry) {}

  lockConflict(sqlState: string): void {
    this.registry.lockConflicts.inc({ sqlstate: sqlState });
  }

  retry(operation: string, reason: string): void {
    this.registry.retries.inc({ operation, reason });
  }
}
