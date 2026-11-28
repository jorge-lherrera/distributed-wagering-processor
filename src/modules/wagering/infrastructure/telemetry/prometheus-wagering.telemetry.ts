import { Injectable, Logger } from '@nestjs/common';
import { MetricsRegistry } from '../../../../shared/infrastructure/metrics/metrics.registry';
import { type Channel, WageringTelemetry } from '../../application/ports/wagering.ports';
import type {
  FailureCode,
  WagerTransactionKind,
  WagerTransactionStatus,
} from '../../domain/transaction/wager-transaction-kind';

@Injectable()
export class PrometheusWageringTelemetry extends WageringTelemetry {
  private readonly logger = new Logger('Wagering');

  constructor(private readonly metrics: MetricsRegistry) {
    super();
  }

  transactionSettled(
    kind: WagerTransactionKind,
    status: WagerTransactionStatus,
    channel: Channel,
    durationSeconds: number,
  ): void {
    this.metrics.transactions.inc({ kind, status, channel });
    this.metrics.processingDuration.observe({ channel, kind }, durationSeconds);
  }

  duplicateDetected(layer: 'idempotency' | 'inbox'): void {
    this.metrics.duplicates.inc({ layer });
  }

  transactionRejected(transactionId: string, walletId: string, failureCode: FailureCode): void {
    this.metrics.rejections.inc({ failure_code: failureCode });
    this.logger.log({ transactionId, walletId, failureCode }, 'Transaction rejected');
  }

  reconciliationDivergence(walletId: string, difference: string): void {
    this.metrics.reconciliationDivergences.inc();
    this.logger.error({ walletId, difference }, 'Wallet balance diverges from its ledger');
  }
}
