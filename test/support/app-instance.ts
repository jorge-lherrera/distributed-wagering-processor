import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Subprocess } from 'bun';
import { testEnvironment } from './environment';
import type { TestQueues } from './queues';

const ROOT = resolve(import.meta.dir, '..', '..');
const LOG_DIR = join(ROOT, 'tmp', 'test-logs');
const STARTUP_TIMEOUT_MS = 30_000;
let nextPort = 3400 + Math.floor(Math.random() * 400);

export interface InstanceOptions {
  name: string;
  queues: TestQueues;
  workers?: string[];
  env?: Record<string, string>;
}

export class AppInstance {
  private process: Subprocess | undefined;
  readonly port: number;

  private constructor(private readonly options: InstanceOptions) {
    nextPort += 1;
    this.port = nextPort;
  }

  static async start(options: InstanceOptions): Promise<AppInstance> {
    const instance = new AppInstance(options);
    await instance.launch();
    return instance;
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  get exitCode(): number | null {
    return this.process?.exitCode ?? null;
  }

  async launch(extraEnv: Record<string, string> = {}): Promise<void> {
    mkdirSync(LOG_DIR, { recursive: true });
    const logFile = Bun.file(join(LOG_DIR, `${this.options.name}-${this.port}-${Date.now()}.log`));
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
    await this.waitUntilReady();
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
