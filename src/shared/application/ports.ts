export abstract class Clock {
  abstract now(): Date;
}

export abstract class IdGenerator {
  abstract next(): string;
}

export interface UnitOfWorkOptions {
  isolation?: 'read-committed' | 'repeatable-read';
  readOnly?: boolean;
}

export abstract class UnitOfWork {
  abstract run<T>(work: () => Promise<T>, options?: UnitOfWorkOptions): Promise<T>;
}

export abstract class FaultInjector {
  abstract hit(point: string): void;
  abstract fail(point: string): void;
}
