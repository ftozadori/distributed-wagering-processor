#!/bin/bash
set -euo pipefail

Q=http://localhost:4566/000000000000

# a fila principal precisa do ARN dela
awslocal sqs create-queue --queue-name wager-transactions-dlq.fifo \
  --attributes FifoQueue=true

DLQ_ARN=$(awslocal sqs get-queue-attributes \
  --queue-url "$Q/wager-transactions-dlq.fifo" \
  --attribute-names QueueArn --query 'Attributes.QueueArn' --output text)

#Fila principal com redrive para a DLQ após 5 recebimentos
cat > /tmp/main-queue.json <<EOF
{
  "FifoQueue": "true",
  "VisibilityTimeout": "30",
  "RedrivePolicy": "{\"deadLetterTargetArn\":\"$DLQ_ARN\",\"maxReceiveCount\":\"5\"}"
}
EOF
awslocal sqs create-queue --queue-name wager-transactions.fifo \
  --attributes file:///tmp/main-queue.json

#Fila onde a outbox publica os eventos de integração
awslocal sqs create-queue --queue-name wallet-events.fifo \
  --attributes FifoQueue=true

echo "SQS queues ready"