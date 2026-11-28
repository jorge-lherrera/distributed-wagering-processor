import type { WagerTransaction } from './transaction/wager-transaction';

export interface PendingReferencePolicyProps {
  ttlMs: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export class PendingReferencePolicy {
  constructor(private readonly props: PendingReferencePolicyProps) {}

  deadlineOf(transaction: WagerTransaction): Date {
    return new Date(transaction.createdAt.getTime() + this.props.ttlMs);
  }

  isExpired(transaction: WagerTransaction, now: Date): boolean {
    return now.getTime() >= this.deadlineOf(transaction).getTime();
  }

  nextAttemptAt(transaction: WagerTransaction, now: Date): Date {
    const delay = Math.min(
      this.props.baseDelayMs * 2 ** transaction.attempts,
      this.props.maxDelayMs,
    );
    const candidate = now.getTime() + delay;
    return new Date(Math.min(candidate, this.deadlineOf(transaction).getTime()));
  }
}
