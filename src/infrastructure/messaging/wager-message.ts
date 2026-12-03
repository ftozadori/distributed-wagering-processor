import type { SubmitWagerCommand } from '../../application/wager-command';

export interface WagerTransactionRequestedMessage {
  messageId: string;
  type: 'WagerTransactionRequested';
  occurredAt: string;
  correlationId?: string;
  data: Record<string, unknown>;
}

export class MalformedMessageError extends Error {
  constructor(reason: string) {
    super(`Mensagem malformada: ${reason}`);
    this.name = 'MalformedMessageError';
  }
}

export interface ParsedWagerMessage {
  messageId: string;
  correlationId: string;
  command: SubmitWagerCommand;
}

export function parseWagerMessage(body: string | undefined): ParsedWagerMessage {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body ?? '');
  } catch {
    throw new MalformedMessageError('corpo não é JSON');
  }
  const msg = parsed as Partial<WagerTransactionRequestedMessage>;
  if (typeof msg !== 'object' || msg === null) throw new MalformedMessageError('corpo não é objeto');
  if (typeof msg.messageId !== 'string' || msg.messageId === '') throw new MalformedMessageError('messageId ausente');
  if (msg.type !== 'WagerTransactionRequested') throw new MalformedMessageError(`type inesperado: ${String(msg.type)}`);
  if (typeof msg.data !== 'object' || msg.data === null) throw new MalformedMessageError('data ausente');

  const d = msg.data;
  return {
    messageId: msg.messageId,
    correlationId: typeof msg.correlationId === 'string' ? msg.correlationId : msg.messageId,
    command: {
      idempotencyKey: d.idempotencyKey as string,
      providerId: d.providerId as string,
      externalTransactionId: d.externalTransactionId as string,
      playerId: d.playerId as string,
      walletId: d.walletId as string,
      roundId: d.roundId as string,
      gameId: d.gameId as string,
      kind: d.kind as string,
      money: d.money as SubmitWagerCommand['money'],
      referenceExternalTransactionId:
        d.referenceExternalTransactionId === undefined || d.referenceExternalTransactionId === null
          ? undefined
          : (d.referenceExternalTransactionId as string),
    },
  };
}
