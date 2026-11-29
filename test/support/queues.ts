import {
  CreateQueueCommand,
  DeleteMessageBatchCommand,
  GetQueueAttributesCommand,
  type Message,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import { testEnvironment } from './environment';

export interface TestQueues {
  commands: string;
  dlq: string;
  events: string;
  urls: { commands: string; dlq: string; events: string };
}

export function sqsClient(): SQSClient {
  return new SQSClient({
    endpoint: testEnvironment.sqsEndpoint,
    region: testEnvironment.sqsRegion,
  });
}

const FIFO = { FifoQueue: 'true', ContentBasedDeduplication: 'false' };

export async function createTestQueues(sqs: SQSClient, label: string): Promise<TestQueues> {
  const suffix = `${label}-${Bun.randomUUIDv7().slice(-12)}`;
  const names = {
    commands: `cmd-${suffix}.fifo`,
    dlq: `dlq-${suffix}.fifo`,
    events: `evt-${suffix}.fifo`,
  };
  const dlqUrl = await create(sqs, names.dlq, FIFO);
  const dlqArn = (
    await sqs.send(
      new GetQueueAttributesCommand({ QueueUrl: dlqUrl, AttributeNames: ['QueueArn'] }),
    )
  ).Attributes?.['QueueArn'];
  const commandsUrl = await create(sqs, names.commands, {
    ...FIFO,
    VisibilityTimeout: '30',
    RedrivePolicy: JSON.stringify({ deadLetterTargetArn: dlqArn, maxReceiveCount: 20 }),
  });
  const eventsUrl = await create(sqs, names.events, FIFO);
  return { ...names, urls: { commands: commandsUrl, dlq: dlqUrl, events: eventsUrl } };
}

async function create(
  sqs: SQSClient,
  name: string,
  attributes: Record<string, string>,
): Promise<string> {
  const output = await sqs.send(
    new CreateQueueCommand({ QueueName: name, Attributes: attributes }),
  );
  if (output.QueueUrl === undefined) {
    throw new Error(`queue ${name} not created`);
  }
  return output.QueueUrl;
}

export async function sendCommand(
  sqs: SQSClient,
  queueUrl: string,
  body: object | string,
  groupId: string,
  deduplicationId: string = Bun.randomUUIDv7(),
): Promise<void> {
  await sqs.send(
    new SendMessageCommand({
      QueueUrl: queueUrl,
      MessageBody: typeof body === 'string' ? body : JSON.stringify(body),
      MessageGroupId: groupId,
      MessageDeduplicationId: deduplicationId,
    }),
  );
}

export async function drainQueue(
  sqs: SQSClient,
  queueUrl: string,
  options: {
    idleRounds?: number;
    until?: (messages: Message[]) => boolean;
    timeoutMs?: number;
  } = {},
): Promise<Message[]> {
  const collected: Message[] = [];
  const deadline = Date.now() + (options.timeoutMs ?? 30_000);
  let idle = 0;
  let drained = false;
  while (!drained && Date.now() < deadline) {
    const batch = await receiveAndDelete(sqs, queueUrl);
    collected.push(...batch);
    idle = batch.length === 0 ? idle + 1 : 0;
    drained =
      options.until === undefined ? idle >= (options.idleRounds ?? 2) : options.until(collected);
  }
  return collected;
}

async function receiveAndDelete(sqs: SQSClient, queueUrl: string): Promise<Message[]> {
  const output = await sqs.send(
    new ReceiveMessageCommand({
      QueueUrl: queueUrl,
      MaxNumberOfMessages: 10,
      WaitTimeSeconds: 1,
      MessageAttributeNames: ['All'],
    }),
  );
  const batch = output.Messages ?? [];
  if (batch.length === 0) {
    return batch;
  }
  await sqs.send(
    new DeleteMessageBatchCommand({
      QueueUrl: queueUrl,
      Entries: batch.map((message, index) => ({
        Id: String(index),
        ReceiptHandle: message.ReceiptHandle,
      })),
    }),
  );
  return batch;
}
