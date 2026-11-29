import { CreateQueueCommand, GetQueueAttributesCommand, SQSClient } from '@aws-sdk/client-sqs';

const endpoint = process.env['SQS_ENDPOINT'];
if (endpoint === undefined) {
  process.stderr.write('SQS_ENDPOINT must be set\n');
  process.exit(1);
}

const commandsQueue = process.env['SQS_COMMANDS_QUEUE'] ?? 'wager-transactions.fifo';
const commandsDlq = process.env['SQS_COMMANDS_DLQ'] ?? 'wager-transactions-dlq.fifo';
const eventsQueue = process.env['SQS_EVENTS_QUEUE'] ?? 'wager-events.fifo';
const redriveMaxReceiveCount = process.env['SQS_REDRIVE_MAX_RECEIVE_COUNT'] ?? '50';
const visibilityTimeout = process.env['SQS_VISIBILITY_TIMEOUT_SECONDS'] ?? '30';

const sqs = new SQSClient({ endpoint, region: process.env['SQS_REGION'] ?? 'us-east-1' });

const FIFO = { FifoQueue: 'true', ContentBasedDeduplication: 'false' };
const RETENTION_SECONDS = String(14 * 24 * 60 * 60);

async function createQueue(name: string, attributes: Record<string, string>): Promise<string> {
  const output = await sqs.send(
    new CreateQueueCommand({ QueueName: name, Attributes: attributes }),
  );
  if (output.QueueUrl === undefined) {
    throw new Error(`Queue ${name} was not created`);
  }
  return output.QueueUrl;
}

async function main(): Promise<void> {
  const dlqUrl = await createQueue(commandsDlq, {
    ...FIFO,
    MessageRetentionPeriod: RETENTION_SECONDS,
  });
  const dlqAttributes = await sqs.send(
    new GetQueueAttributesCommand({ QueueUrl: dlqUrl, AttributeNames: ['QueueArn'] }),
  );
  const dlqArn = dlqAttributes.Attributes?.['QueueArn'];
  if (dlqArn === undefined) {
    throw new Error(`Queue ${commandsDlq} has no ARN`);
  }
  await createQueue(commandsQueue, {
    ...FIFO,
    VisibilityTimeout: visibilityTimeout,
    RedrivePolicy: JSON.stringify({
      deadLetterTargetArn: dlqArn,
      maxReceiveCount: Number(redriveMaxReceiveCount),
    }),
  });
  await createQueue(eventsQueue, { ...FIFO, MessageRetentionPeriod: RETENTION_SECONDS });
  process.stdout.write(
    `${JSON.stringify({ created: [commandsDlq, commandsQueue, eventsQueue] })}\n`,
  );
}

try {
  await main();
} catch (error) {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
  process.exit(1);
} finally {
  sqs.destroy();
}
