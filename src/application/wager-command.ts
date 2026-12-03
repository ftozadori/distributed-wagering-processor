import type { FailureCode } from '../domain/failure-code';
import type { MoneyProps } from '../domain/money';
import type { WagerTransactionStatus } from '../domain/wager-transaction';

export interface SubmitWagerCommand {
  idempotencyKey: string;
  providerId: string;
  externalTransactionId: string;
  playerId: string;
  walletId: string;
  roundId: string;
  gameId: string;
  kind: string;
  money: MoneyProps;
  referenceExternalTransactionId?: string;
}

export interface ProcessingContext {
  correlationId: string;
  inbox?: { consumerName: string; messageId: string };
}

export interface WagerResult {
  transactionId: string;
  status: WagerTransactionStatus;
  balance: MoneyProps;
  idempotentReplay: boolean;
  failureCode?: FailureCode;
}
