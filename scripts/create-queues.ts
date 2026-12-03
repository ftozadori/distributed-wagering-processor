import { CreateQueueCommand, GetQueueAttributesCommand, SQSClient } from '@aws-sdk/client-sqs';

const sqs = new SQSClient({
  region: process.env.AWS_REGION ?? 'us-east-1',
  endpoint: process.env.AWS_ENDPOINT ?? 'http://localhost:4566',
  credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
});

const dlq = await sqs.send(
  new CreateQueueCommand({ QueueName: 'wager-transactions-dlq.fifo', Attributes: { FifoQueue: 'true' } }),
);
const { Attributes } = await sqs.send(
  new GetQueueAttributesCommand({ QueueUrl: dlq.QueueUrl, AttributeNames: ['QueueArn'] }),
);
await sqs.send(
  new CreateQueueCommand({
    QueueName: 'wager-transactions.fifo',
    Attributes: {
      FifoQueue: 'true',
      VisibilityTimeout: '30',
      RedrivePolicy: JSON.stringify({ deadLetterTargetArn: Attributes?.QueueArn, maxReceiveCount: '5' }),
    },
  }),
);
await sqs.send(new CreateQueueCommand({ QueueName: 'wallet-events.fifo', Attributes: { FifoQueue: 'true' } }));
console.log('Filas SQS prontas');
