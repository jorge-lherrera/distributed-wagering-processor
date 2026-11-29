import json
import os

import boto3

FIFO = {"FifoQueue": "true", "ContentBasedDeduplication": "false"}
RETENTION_SECONDS = str(14 * 24 * 60 * 60)

commands_queue = os.environ.get("SQS_COMMANDS_QUEUE", "wager-transactions.fifo")
commands_dlq = os.environ.get("SQS_COMMANDS_DLQ", "wager-transactions-dlq.fifo")
events_queue = os.environ.get("SQS_EVENTS_QUEUE", "wager-events.fifo")
visibility_timeout = os.environ.get("SQS_VISIBILITY_TIMEOUT_SECONDS", "30")
redrive_max_receive_count = int(os.environ.get("SQS_REDRIVE_MAX_RECEIVE_COUNT", "50"))

sqs = boto3.client(
    "sqs",
    endpoint_url=os.environ.get("AWS_ENDPOINT_URL"),
    region_name=os.environ.get("AWS_DEFAULT_REGION", "us-east-1"),
)

dlq_url = sqs.create_queue(
    QueueName=commands_dlq,
    Attributes={**FIFO, "MessageRetentionPeriod": RETENTION_SECONDS},
)["QueueUrl"]
dlq_arn = sqs.get_queue_attributes(QueueUrl=dlq_url, AttributeNames=["QueueArn"])["Attributes"][
    "QueueArn"
]
redrive_policy = json.dumps(
    {"deadLetterTargetArn": dlq_arn, "maxReceiveCount": redrive_max_receive_count},
    separators=(",", ":"),
)
sqs.create_queue(
    QueueName=commands_queue,
    Attributes={**FIFO, "VisibilityTimeout": visibility_timeout, "RedrivePolicy": redrive_policy},
)
sqs.create_queue(
    QueueName=events_queue,
    Attributes={**FIFO, "MessageRetentionPeriod": RETENTION_SECONDS},
)
print(json.dumps({"created": [commands_dlq, commands_queue, events_queue]}))
