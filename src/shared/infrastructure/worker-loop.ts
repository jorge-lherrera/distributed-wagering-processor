import { Logger } from '@nestjs/common';

export interface WorkerLoopOptions {
  name: string;
  idleDelayMs: number;
  errorDelayMs: number;
  tick: (signal: AbortSignal) => Promise<boolean>;
}

export class WorkerLoop {
  private readonly logger: Logger;
  private readonly controller = new AbortController();
  private running: Promise<void> | undefined;

  constructor(private readonly options: WorkerLoopOptions) {
    this.logger = new Logger(options.name);
  }

  start(): void {
    if (this.running === undefined) {
      this.running = this.loop();
    }
  }

  async stop(timeoutMs: number): Promise<void> {
    this.controller.abort();
    if (this.running === undefined) {
      return;
    }
    await Promise.race([this.running, Bun.sleep(timeoutMs)]);
  }

  private async loop(): Promise<void> {
    const { signal } = this.controller;
    while (!signal.aborted) {
      await sleepUnlessAborted(await this.runTick(signal), signal);
    }
  }

  private async runTick(signal: AbortSignal): Promise<number> {
    try {
      return (await this.options.tick(signal)) ? 0 : this.options.idleDelayMs;
    } catch (error) {
      this.logger.warn(
        { err: error instanceof Error ? error : undefined },
        `${this.options.name} iteration failed`,
      );
      return this.options.errorDelayMs;
    }
  }
}

export function sleepUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}
