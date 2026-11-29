import { Injectable, Logger } from '@nestjs/common';
import { MetricsRegistry } from '../../../../shared/infrastructure/metrics/metrics.registry';
import {
  type Channel,
  type ReplayReport,
  type SettlementReport,
  WageringTelemetry,
} from '../../application/ports/wagering.ports';
import { WagerTransactionStatus } from '../../domain/transaction/wager-transaction-kind';

function traceFields(channel: Channel, correlationId: string | undefined, messageId?: string) {
  return channel === 'http' ? {} : { correlationId, messageId };
}

const SETTLEMENT_MESSAGES: Readonly<Record<WagerTransactionStatus, string>> = {
  [WagerTransactionStatus.Pending]: 'Transaction accepted',
  [WagerTransactionStatus.PendingReference]: 'Transaction waiting for its reference',
  [WagerTransactionStatus.Processed]: 'Transaction processed',
  [WagerTransactionStatus.Rejected]: 'Transaction rejected',
  [WagerTransactionStatus.Failed]: 'Transaction failed',
};

@Injectable()
export class PrometheusWageringTelemetry extends WageringTelemetry {
  private readonly logger = new Logger('Wagering');

  constructor(private readonly metrics: MetricsRegistry) {
    super();
  }

  transactionSettled(report: SettlementReport): void {
    const { kind, status, channel } = report;
    this.metrics.processingDuration.observe({ channel, kind }, report.durationSeconds);
    if (status === WagerTransactionStatus.PendingReference) {
      this.metrics.pendingReferences.inc({ kind, channel });
    } else {
      this.metrics.transactions.inc({ kind, status, channel });
    }
    if (status === WagerTransactionStatus.Rejected && report.failureCode !== undefined) {
      this.metrics.rejections.inc({ failure_code: report.failureCode });
    }
    this.logger.log(
      {
        ...traceFields(channel, report.correlationId, report.messageId),
        transactionId: report.transactionId,
        walletId: report.walletId,
        providerId: report.providerId,
        kind,
        status,
        channel,
        failureCode: report.failureCode,
      },
      SETTLEMENT_MESSAGES[status],
    );
  }

  idempotentReplay(report: ReplayReport): void {
    this.metrics.duplicates.inc({ layer: 'idempotency' });
    this.logger.log(
      {
        ...traceFields(report.channel, report.correlationId, report.messageId),
        transactionId: report.transactionId,
        walletId: report.walletId,
        providerId: report.providerId,
        status: report.status,
        channel: report.channel,
      },
      'Idempotent replay',
    );
  }

  duplicateDetected(layer: 'idempotency' | 'inbox'): void {
    this.metrics.duplicates.inc({ layer });
  }

  reconciliationDivergence(walletId: string, difference: string): void {
    this.metrics.reconciliationDivergences.inc();
    this.logger.error({ walletId, difference }, 'Wallet balance diverges from its ledger');
  }
}
