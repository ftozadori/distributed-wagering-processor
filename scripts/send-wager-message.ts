import { SendMessageCommand } from '@aws-sdk/client-sqs';
import { config } from '../src/config';
import { createSqsClient } from '../src/infrastructure/messaging/sqs-client';

const [walletId, playerId, kind = 'BET', amount = '10.00', reference] = process.argv.slice(2);
if (!walletId || !playerId) {
  console.error('uso: bun run scripts/send-wager-message.ts <walletId> <playerId> [kind] [amount] [referenceExternalTransactionId]');
  process.exit(1);
}

const externalTransactionId = `ext-${Bun.randomUUIDv7()}`;
const messageId = `msg-${Bun.randomUUIDv7()}`;
const body = {
  messageId,
  type: 'WagerTransactionRequested',
  occurredAt: new Date().toISOString(),
  data: {
    providerId: 'provider-a',
    externalTransactionId,
    idempotencyKey: `provider-a:${externalTransactionId}`,
    playerId,
    walletId,
    roundId: 'round-1',
    gameId: 'fortune-chimp',
    kind,
    money: { amount, currency: 'BRL' },
    ...(reference ? { referenceExternalTransactionId: reference } : {}),
  },
};

await createSqsClient().send(
  new SendMessageCommand({
    QueueUrl: config.queues.wager,
    MessageBody: JSON.stringify(body),
    MessageGroupId: walletId,
    MessageDeduplicationId: messageId,
  }),
);
console.log(JSON.stringify({ messageId, externalTransactionId }, null, 2));
