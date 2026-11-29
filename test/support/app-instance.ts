import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Subprocess } from 'bun';
import { testEnvironment } from './environment';
import type { TestQueues } from './queues';

const ROOT = resolve(import.meta.dir, '..', '..');
const LOG_DIR = join(ROOT, 'tmp', 'test-logs');
const STARTUP_TIMEOUT_MS = 30_000;
const LAUNCH_ATTEMPTS = 3;

async function freePort(): Promise<number> {
  const probe = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response(null) });
  const port = probe.port;
  await probe.stop(true);
  if (port === undefined) {
    throw new Error('could not reserve a free port');
  }
  return port;
}

class PortInUseError extends Error {}

export interface InstanceOptions {
  name: string;
  queues: TestQueues;
  workers?: string[];
  env?: Record<string, string>;
}

export class AppInstance {
  private process: Subprocess | undefined;
  private logPath = '';
  private currentPort = 0;

  private constructor(private readonly options: InstanceOptions) {}

  static async start(options: InstanceOptions): Promise<AppInstance> {
    const instance = new AppInstance(options);
    await instance.launch();
    return instance;
  }

  static async spawnExpectingExit(options: InstanceOptions): Promise<AppInstance> {
    const instance = new AppInstance(options);
    instance.currentPort = await freePort();
    instance.spawn({});
    return instance;
  }

  get port(): number {
    return this.currentPort;
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  get exitCode(): number | null {
    return this.process?.exitCode ?? null;
  }

  async launch(extraEnv: Record<string, string> = {}): Promise<void> {
    if (this.currentPort === 0) {
      this.currentPort = await freePort();
    }
    for (let attempt = 1; ; attempt += 1) {
      this.spawn(extraEnv);
      try {
        await this.waitUntilReady();
        return;
      } catch (error) {
        if (!(error instanceof PortInUseError) || attempt >= LAUNCH_ATTEMPTS) {
          throw error;
        }
        this.currentPort = await freePort();
      }
    }
  }

  private spawn(extraEnv: Record<string, string>): void {
    mkdirSync(LOG_DIR, { recursive: true });
    this.logPath = join(LOG_DIR, `${this.options.name}-${this.port}-${Date.now()}.log`);
    const logFile = Bun.file(this.logPath);
    this.process = Bun.spawn(['bun', 'src/main.ts'], {
      cwd: ROOT,
      env: {
        ...process.env,
        HTTP_PORT: String(this.port),
        INSTANCE_ID: this.options.name,
        LOG_LEVEL: process.env['TEST_APP_LOG_LEVEL'] ?? 'info',
        DATABASE_URL: testEnvironment.appDatabaseUrl,
        SQS_ENDPOINT: testEnvironment.sqsEndpoint,
        SQS_REGION: testEnvironment.sqsRegion,
        SQS_COMMANDS_QUEUE: this.options.queues.commands,
        SQS_COMMANDS_DLQ: this.options.queues.dlq,
        SQS_EVENTS_QUEUE: this.options.queues.events,
        SQS_WAIT_TIME_SECONDS: '1',
        APP_WORKERS: (this.options.workers ?? ['consumer', 'outbox', 'pending-references']).join(
          ',',
        ),
        SHUTDOWN_TIMEOUT_MS: '8000',
        ...this.options.env,
        ...extraEnv,
      },
      stdout: logFile,
      stderr: logFile,
    });
  }

  async log(): Promise<string> {
    return this.logPath === '' ? '' : Bun.file(this.logPath).text();
  }

  async stop(): Promise<number> {
    const child = this.process;
    if (child === undefined || child.exitCode !== null) {
      return child?.exitCode ?? 0;
    }
    child.kill('SIGTERM');
    return child.exited;
  }

  async kill(): Promise<void> {
    const child = this.process;
    if (child !== undefined && child.exitCode === null) {
      child.kill('SIGKILL');
      await child.exited;
    }
  }

  async exited(): Promise<number> {
    return this.process?.exited ?? 0;
  }

  async restart(extraEnv: Record<string, string> = {}): Promise<void> {
    await this.kill();
    await this.launch(extraEnv);
  }

  private async waitUntilReady(): Promise<void> {
    const deadline = Date.now() + STARTUP_TIMEOUT_MS;
    let ready = await this.probeReady();
    while (!ready && Date.now() < deadline) {
      await Bun.sleep(200);
      ready = await this.probeReady();
    }
    if (!ready) {
      throw new Error(`${this.options.name} did not become ready on port ${this.port}`);
    }
  }

  private async probeReady(): Promise<boolean> {
    const exitCode = this.process?.exitCode;
    if (exitCode !== null && exitCode !== undefined) {
      if ((await this.log()).includes('EADDRINUSE')) {
        throw new PortInUseError(`${this.options.name} could not bind port ${this.port}`);
      }
      throw new Error(`${this.options.name} exited during startup (${exitCode})`);
    }
    try {
      return (await fetch(`${this.baseUrl}/health/ready`)).ok;
    } catch {
      return false;
    }
  }
}

export async function startInstances(
  count: number,
  options: Omit<InstanceOptions, 'name'> & { prefix: string },
): Promise<AppInstance[]> {
  return Promise.all(
    Array.from({ length: count }, (_, index) =>
      AppInstance.start({ ...options, name: `${options.prefix}-${index + 1}` }),
    ),
  );
}

export async function stopAll(instances: AppInstance[]): Promise<void> {
  await Promise.all(instances.map((instance) => instance.kill()));
}
