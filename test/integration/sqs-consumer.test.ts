import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { MikroORM } from '@mikro-orm/postgresql';
import { ProcessWagerTransaction } from '../../src/application/process-wager-transaction';
import type { WalletStore } from '../../src/application/ports/wallet-store';
import { WagerQueueConsumer } from '../../src/infrastructure/messaging/wager-queue-consumer';
import { createTestOrm } from '../support/database';
import { buildApp, count, ledgerSnapshot, newPlayerId, wagerCommand } from '../support/fixtures';
import { consumerOptions, createTestQueues, receiveAll, sendWagerMessage, sqs } from '../support/sqs';

let orm: MikroORM;
let app: ReturnType<typeof buildApp>;
const brl = (amount: string) => ({ amount, currency: 'BRL' });

beforeAll(async () => {
  orm = await createTestOrm();
  app = buildApp(orm);
});

afterAll(async () => {
  await orm.close(true);
});

const openWallet = (amount = '100.00') =>
  app.createWallet.execute({ playerId: newPlayerId(), initialBalance: brl(amount) }, { correlationId: 't' });

async function setup(processWager: ProcessWagerTransaction = app.processWager) {
  const queues = await createTestQueues();
  const consumer = new WagerQueueConsumer(sqs, processWager, consumerOptions(queues));
  return { queues, consumer };
}

function flakyStore(failures: number): WalletStore {
  let remaining = failures;
  return {
    transaction: (work) => {
      if (remaining-- > 0) {
        return Promise.reject(Object.assign(new Error('connection failure'), { code: '08006' }));
      }
      return app.store.transaction(work);
    },
  };
}

describe('Consumer SQS', () => {
  test('processa a mensagem, faz ack e aplica o débito', async () => {
    const { queues, consumer } = await setup();
    const wallet = await openWallet();
    await sendWagerMessage(queues.queueUrl, wagerCommand(wallet, { money: brl('30.00') }));

    expect(await consumer.pollOnce()).toEqual(['acked']);
    expect((await ledgerSnapshot(orm, wallet.id)).stored).toBe('70.00');
    expect(await receiveAll(queues.queueUrl)).toHaveLength(0);
  });

  test('mesma mensagem entregue duas vezes → um único débito (inbox)', async () => {
    const { queues, consumer } = await setup();
    const wallet = await openWallet();
    const cmd = wagerCommand(wallet, { money: brl('10.00') });
    const messageId = await sendWagerMessage(queues.queueUrl, cmd);
    await sendWagerMessage(queues.queueUrl, cmd, messageId);

    const outcomes = [...(await consumer.pollOnce()), ...(await consumer.pollOnce())];
    expect(outcomes.filter((o) => o === 'acked')).toHaveLength(2);
    expect((await ledgerSnapshot(orm, wallet.id)).stored).toBe('90.00');
  });

  test('REJECTED por regra de negócio → ack (não vai para a DLQ)', async () => {
    const { queues, consumer } = await setup();
    const wallet = await openWallet('5.00');
    await sendWagerMessage(queues.queueUrl, wagerCommand(wallet, { money: brl('50.00') }));

    expect(await consumer.pollOnce()).toEqual(['acked']);
    expect(await receiveAll(queues.dlqUrl)).toHaveLength(0);
  });

  test('mensagem malformada → DLQ direto, com o motivo', async () => {
    const { queues, consumer } = await setup();
    const wallet = await openWallet();
    await sendWagerMessage(queues.queueUrl, wagerCommand(wallet), 'x', '{isso não é json');

    expect(await consumer.pollOnce()).toEqual(['dead_lettered']);
    const [dead] = await receiveAll(queues.dlqUrl);
    expect(dead?.MessageAttributes?.failureReason?.StringValue).toBe('MALFORMED_MESSAGE');
  });

  test('payload inválido (valor com 1 casa) → DLQ direto, sem efeito', async () => {
    const { queues, consumer } = await setup();
    const wallet = await openWallet();
    await sendWagerMessage(queues.queueUrl, wagerCommand(wallet, { money: brl('1.5') }));

    expect(await consumer.pollOnce()).toEqual(['dead_lettered']);
    const [dead] = await receiveAll(queues.dlqUrl);
    expect(dead?.MessageAttributes?.failureReason?.StringValue).toBe('INVALID_MONEY');
    expect((await ledgerSnapshot(orm, wallet.id)).stored).toBe('100.00');
  });

  test('falha transitória → retry com backoff → processa quando o banco volta', async () => {
    const { queues, consumer } = await setup(new ProcessWagerTransaction(flakyStore(1)));
    const wallet = await openWallet();
    await sendWagerMessage(queues.queueUrl, wagerCommand(wallet, { money: brl('10.00') }));

    expect(await consumer.pollOnce()).toEqual(['retry_scheduled']);
    expect(await consumer.pollOnce()).toEqual([]);
    await Bun.sleep(1_200);
    expect(await consumer.pollOnce()).toEqual(['acked']);
    expect((await ledgerSnapshot(orm, wallet.id)).stored).toBe('90.00');
  });

  test('falha transitória persistente → DLQ após maxAttempts, sem efeito', async () => {
    const { queues, consumer } = await setup(new ProcessWagerTransaction(flakyStore(99)));
    const wallet = await openWallet();
    await sendWagerMessage(queues.queueUrl, wagerCommand(wallet));

    const outcomes: string[] = [];
    while (!outcomes.includes('dead_lettered')) {
      outcomes.push(...(await consumer.pollOnce()));
      if (outcomes.length > 10) throw new Error('não chegou na DLQ');
    }
    expect(outcomes.filter((o) => o === 'retry_scheduled')).toHaveLength(2);
    const [dead] = await receiveAll(queues.dlqUrl);
    expect(dead?.MessageAttributes?.failureReason?.StringValue).toBe('TRANSIENT_FAILURE_RETRIES_EXHAUSTED');
    expect((await ledgerSnapshot(orm, wallet.id)).stored).toBe('100.00');
  });

  test('worker morre DEPOIS do commit e ANTES do ack → redelivery não duplica', async () => {
    const { queues, consumer } = await setup();
    const wallet = await openWallet();
    const cmd = wagerCommand(wallet, { money: brl('10.00') });
    const messageId = await sendWagerMessage(queues.queueUrl, cmd);

    const [received] = await receiveAll(queues.queueUrl);
    expect(received).toBeDefined();
    await app.processWager.execute(cmd, {
      correlationId: 'worker-1',
      inbox: { consumerName: 'wager-transactions-consumer', messageId },
    });

    await Bun.sleep(2_200);
    expect(await consumer.pollOnce()).toEqual(['acked']);

    expect((await ledgerSnapshot(orm, wallet.id)).stored).toBe('90.00');
    expect(
      await count(orm, `SELECT count(*) n FROM inbox_messages WHERE message_id = ?`, [messageId]),
    ).toBe(1);
  });

  test('shutdown gracioso: termina a mensagem em andamento e devolve o resto do lote', async () => {
    const queues = await createTestQueues();
    let consumer!: WagerQueueConsumer;
    const stopsDuringFirst = new ProcessWagerTransaction(app.store);
    const original = stopsDuringFirst.execute.bind(stopsDuringFirst);
    let calls = 0;
    stopsDuringFirst.execute = async (...args) => {
      if (calls++ === 0) void consumer.stop();
      return original(...args);
    };
    consumer = new WagerQueueConsumer(sqs, stopsDuringFirst, consumerOptions(queues));

    const wallet = await openWallet();
    await sendWagerMessage(queues.queueUrl, wagerCommand(wallet, { money: brl('1.00') }));
    await sendWagerMessage(queues.queueUrl, wagerCommand(wallet, { money: brl('2.00') }));

    const outcomes = await consumer.pollOnce();
    expect(outcomes[0]).toBe('acked');
    expect(outcomes.slice(1).every((o) => o === 'returned')).toBe(true);

    const remaining = (await receiveAll(queues.queueUrl)).length + outcomes.filter((o) => o === 'acked').length;
    expect(remaining).toBe(2);
  });

  test('start/stop real: long polling é interrompido rápido no stop', async () => {
    const queues = await createTestQueues();
    const consumer = new WagerQueueConsumer(sqs, app.processWager, { ...consumerOptions(queues), waitTimeSeconds: 10 });
    consumer.start();
    await Bun.sleep(300);
    const started = Date.now();
    await consumer.stop();
    expect(Date.now() - started).toBeLessThan(3_000);
  });
});
