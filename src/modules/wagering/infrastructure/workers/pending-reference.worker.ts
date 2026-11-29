import {
  type BeforeApplicationShutdown,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { RuntimeSettings } from '../../../../shared/infrastructure/core.module';
import { WorkerLoop } from '../../../../shared/infrastructure/worker-loop';
import {
  type PendingResolution,
  ResolvePendingReferencesUseCase,
} from '../../application/commands/resolve-pending-references.use-case';
import type { PendingReferenceClaim } from '../../application/ports/wagering.ports';
import { WagerTransactionStatus } from '../../domain/transaction/wager-transaction-kind';

const ERROR_DELAY_MS = 1_000;

@Injectable()
export class PendingReferenceWorker implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger(PendingReferenceWorker.name);
  private readonly loop: WorkerLoop;

  constructor(
    private readonly resolver: ResolvePendingReferencesUseCase,
    private readonly settings: RuntimeSettings,
  ) {
    this.loop = new WorkerLoop({
      name: 'PendingReferences',
      idleDelayMs: settings.pendingReferencePollIntervalMs,
      errorDelayMs: ERROR_DELAY_MS,
      tick: (signal) => this.tick(signal),
    });
  }

  onApplicationBootstrap(): void {
    if (this.settings.runs('pending-references')) {
      this.loop.start();
    }
  }

  async beforeApplicationShutdown(): Promise<void> {
    await this.loop.stop(this.settings.shutdownTimeoutMs);
  }

  private async tick(signal: AbortSignal): Promise<boolean> {
    const claims = await this.resolver.claim();
    for (const claim of claims) {
      await this.resolveClaim(claim, signal);
    }
    return claims.length > 0;
  }

  private async resolveClaim(claim: PendingReferenceClaim, signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      return;
    }
    try {
      this.logResolution(claim, await this.resolver.resolve(claim));
    } catch (error) {
      this.logger.warn(
        {
          transactionId: claim.transactionId,
          walletId: claim.walletId,
          err: error instanceof Error ? error : undefined,
        },
        'Pending reference resolution failed; it will be retried after its lease',
      );
    }
  }

  private logResolution(claim: PendingReferenceClaim, resolution: PendingResolution): void {
    if (resolution !== WagerTransactionStatus.PendingReference) {
      return;
    }
    this.logger.debug(
      { transactionId: claim.transactionId, walletId: claim.walletId },
      'Reference still missing; transaction rescheduled',
    );
  }
}
