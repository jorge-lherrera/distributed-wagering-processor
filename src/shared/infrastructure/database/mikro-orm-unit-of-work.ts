import {
  ConnectionException,
  DeadlockException,
  DriverException,
  IsolationLevel,
  LockWaitTimeoutException,
  UniqueConstraintViolationException,
} from '@mikro-orm/core';
import { EntityManager } from '@mikro-orm/postgresql';
import { Injectable } from '@nestjs/common';
import {
  ApplicationError,
  TransientInfrastructureError,
  UniqueConstraintViolationError,
} from '../../application/errors';
import { UnitOfWork, type UnitOfWorkOptions } from '../../application/ports';
import { DatabaseMetrics } from './database-metrics';

const MAX_ATTEMPTS = 3;
const RETRY_BASE_MS = 25;
const RETRYABLE_SQLSTATES: ReadonlySet<string> = new Set(['40P01', '40001', '55P03']);
const TRANSIENT_SQLSTATES: ReadonlySet<string> = new Set([
  '57014',
  '57P01',
  '57P02',
  '57P03',
  '53300',
  '08000',
  '08001',
  '08003',
  '08006',
  '25P03',
]);
const UNIQUE_CONSTRAINT_PATTERN = /unique constraint "([^"]+)"/;

function sqlStateOf(error: unknown): string | undefined {
  if (error instanceof DriverException) {
    return error.sqlState ?? error.code;
  }
  if (typeof error === 'object' && error !== null && 'code' in error) {
    return typeof error.code === 'string' ? error.code : undefined;
  }
  return undefined;
}

function isLockConflict(error: unknown, sqlState: string | undefined): boolean {
  return (
    error instanceof DeadlockException ||
    error instanceof LockWaitTimeoutException ||
    (sqlState !== undefined && RETRYABLE_SQLSTATES.has(sqlState))
  );
}

function constraintOf(error: Error): string | undefined {
  if ('constraint' in error && typeof error.constraint === 'string') {
    return error.constraint;
  }
  return UNIQUE_CONSTRAINT_PATTERN.exec(error.message)?.[1];
}

function isConnectionFailure(error: unknown): boolean {
  if (error instanceof ConnectionException) {
    return true;
  }
  if (!(error instanceof Error)) {
    return false;
  }
  return /ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENOTFOUND|Connection terminated|timeout exceeded when trying to connect|Client has encountered a connection error/i.test(
    error.message,
  );
}

@Injectable()
export class MikroOrmUnitOfWork extends UnitOfWork {
  constructor(
    private readonly em: EntityManager,
    private readonly metrics: DatabaseMetrics,
  ) {
    super();
  }

  async run<T>(work: () => Promise<T>, options: UnitOfWorkOptions = {}): Promise<T> {
    return this.attempt(work, options, 1);
  }

  private async attempt<T>(
    work: () => Promise<T>,
    options: UnitOfWorkOptions,
    attempt: number,
  ): Promise<T> {
    try {
      return await this.em.fork().transactional(() => work(), {
        isolationLevel:
          options.isolation === 'repeatable-read'
            ? IsolationLevel.REPEATABLE_READ
            : IsolationLevel.READ_COMMITTED,
        readOnly: options.readOnly ?? false,
      });
    } catch (error) {
      await this.backOffOrThrow(error, attempt);
      return this.attempt(work, options, attempt + 1);
    }
  }

  private async backOffOrThrow(error: unknown, attempt: number): Promise<void> {
    const sqlState = sqlStateOf(error);
    if (!isLockConflict(error, sqlState)) {
      throw this.translate(error, sqlState);
    }
    this.metrics.lockConflict(sqlState ?? 'unknown');
    if (attempt >= MAX_ATTEMPTS) {
      throw new TransientInfrastructureError(
        'Concurrent update conflict, retry later',
        'lock-conflict',
        {
          cause: error,
        },
      );
    }
    this.metrics.retry('transaction', sqlState ?? 'lock-conflict');
    await Bun.sleep(Math.random() * RETRY_BASE_MS * 2 ** attempt);
  }

  private translate(error: unknown, sqlState: string | undefined): unknown {
    if (error instanceof ApplicationError) {
      return error;
    }
    if (error instanceof UniqueConstraintViolationException) {
      return new UniqueConstraintViolationError(constraintOf(error));
    }
    if (
      isConnectionFailure(error) ||
      (sqlState !== undefined && (TRANSIENT_SQLSTATES.has(sqlState) || sqlState.startsWith('08')))
    ) {
      return new TransientInfrastructureError('Database unavailable', 'database-unavailable', {
        cause: error,
      });
    }
    return error;
  }
}
