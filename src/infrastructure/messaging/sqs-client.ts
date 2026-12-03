import { SQSClient } from '@aws-sdk/client-sqs';
import { config } from '../../config';

export function createSqsClient(): SQSClient {
  return new SQSClient({
    region: config.aws.region,
    endpoint: config.aws.endpoint,
    credentials: { accessKeyId: config.aws.accessKeyId, secretAccessKey: config.aws.secretAccessKey },
    requestHandler: { connectionTimeout: 3_000, requestTimeout: 15_000 },
  });
}
