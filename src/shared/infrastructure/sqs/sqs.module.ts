import { GetQueueUrlCommand, SQSClient } from '@aws-sdk/client-sqs';
import {
  type DynamicModule,
  Global,
  Injectable,
  Module,
  type OnApplicationShutdown,
} from '@nestjs/common';
import type { Env } from '../../../config/env';

export class SqsSettings {
  constructor(
    readonly commandsQueue: string,
    readonly commandsDlq: string,
    readonly eventsQueue: string,
    readonly maxReceiveCount: number,
    readonly visibilityTimeoutSeconds: number,
    readonly waitTimeSeconds: number,
    readonly consumerConcurrency: number,
  ) {}
}

@Injectable()
export class QueueUrls implements OnApplicationShutdown {
  private readonly cache = new Map<string, Promise<string>>();

  constructor(private readonly sqs: SQSClient) {}

  resolve(queueName: string): Promise<string> {
    const cached = this.cache.get(queueName);
    if (cached !== undefined) {
      return cached;
    }
    const pending = this.sqs
      .send(new GetQueueUrlCommand({ QueueName: queueName }))
      .then((output) => {
        if (output.QueueUrl === undefined) {
          throw new Error(`Queue ${queueName} not found`);
        }
        return output.QueueUrl;
      })
      .catch((error: unknown) => {
        this.cache.delete(queueName);
        throw error;
      });
    this.cache.set(queueName, pending);
    return pending;
  }

  onApplicationShutdown(): void {
    this.sqs.destroy();
  }
}

@Global()
@Module({})
export class SqsModule {
  static forRoot(env: Env): DynamicModule {
    return {
      module: SqsModule,
      providers: [
        {
          provide: SQSClient,
          useFactory: () =>
            new SQSClient({
              endpoint: env.SQS_ENDPOINT,
              region: env.SQS_REGION,
              maxAttempts: 2,
            }),
        },
        {
          provide: SqsSettings,
          useValue: new SqsSettings(
            env.SQS_COMMANDS_QUEUE,
            env.SQS_COMMANDS_DLQ,
            env.SQS_EVENTS_QUEUE,
            env.SQS_MAX_RECEIVE_COUNT,
            env.SQS_VISIBILITY_TIMEOUT_SECONDS,
            env.SQS_WAIT_TIME_SECONDS,
            env.SQS_CONSUMER_CONCURRENCY,
          ),
        },
        QueueUrls,
      ],
      exports: [SQSClient, SqsSettings, QueueUrls],
    };
  }
}
