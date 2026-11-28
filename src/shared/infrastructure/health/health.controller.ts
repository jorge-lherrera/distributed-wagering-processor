import { GetQueueAttributesCommand, SQSClient } from '@aws-sdk/client-sqs';
import { Controller, Get } from '@nestjs/common';
import {
  HealthCheck,
  type HealthCheckResult,
  HealthCheckService,
  HealthIndicatorService,
  MikroOrmHealthIndicator,
} from '@nestjs/terminus';
import { QueueUrls, SqsSettings } from '../sqs/sqs.module';

const DEPENDENCY_CHECK_TIMEOUT_MS = 1500;

@Controller('health')
export class HealthController {
  constructor(
    private readonly health: HealthCheckService,
    private readonly database: MikroOrmHealthIndicator,
    private readonly indicators: HealthIndicatorService,
    private readonly sqs: SQSClient,
    private readonly urls: QueueUrls,
    private readonly sqsSettings: SqsSettings,
  ) {}

  @Get('live')
  live(): { status: 'ok' } {
    return { status: 'ok' };
  }

  @Get('ready')
  @HealthCheck()
  ready(): Promise<HealthCheckResult> {
    return this.health.check([
      () => this.database.pingCheck('database').withTimeout(DEPENDENCY_CHECK_TIMEOUT_MS),
      () => this.queueCheck(),
    ]);
  }

  private async queueCheck() {
    const indicator = this.indicators.check('sqs');
    try {
      const queueUrl = await this.urls.resolve(this.sqsSettings.commandsQueue);
      await this.sqs.send(
        new GetQueueAttributesCommand({ QueueUrl: queueUrl, AttributeNames: ['QueueArn'] }),
        { abortSignal: AbortSignal.timeout(DEPENDENCY_CHECK_TIMEOUT_MS) },
      );
      return indicator.up();
    } catch (error) {
      return indicator.down({ message: error instanceof Error ? error.message : 'unreachable' });
    }
  }
}
