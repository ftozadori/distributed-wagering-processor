import { Body, Controller, Get, Headers, Inject, Param, Post, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import { InvalidInputError, TransactionNotFoundError } from '../../application/errors';
import { ProcessWagerTransaction } from '../../application/process-wager-transaction';
import type { WalletQueries } from '../../application/ports/wallet-queries';
import { requireUuid } from '../../application/validation';
import type { SubmitWagerCommand, WagerResult } from '../../application/wager-command';
import { WagerTransactionStatus } from '../../domain/wager-transaction';
import { WALLET_QUERIES } from '../tokens';
import type { RequestWithCorrelation } from './correlation.middleware';
import { asObject } from './request-helpers';

function statusFor(result: WagerResult): number {
  switch (result.status) {
    case WagerTransactionStatus.Processed:
      return 200;
    case WagerTransactionStatus.PendingReference:
    case WagerTransactionStatus.Pending:
      return 202;
    case WagerTransactionStatus.Rejected:
      return 422;
    default:
      return 500;
  }
}

function optionalText(value: unknown): string | undefined {
  return value === undefined || value === null ? undefined : (value as string);
}

@Controller()
export class WageringController {
  constructor(
    @Inject(ProcessWagerTransaction) private readonly processWager: ProcessWagerTransaction,
    @Inject(WALLET_QUERIES) private readonly queries: WalletQueries,
  ) {}

  @Post('wagering/transactions')
  async submit(
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: unknown,
    @Req() req: RequestWithCorrelation,
    @Res({ passthrough: true }) res: Response,
  ): Promise<WagerResult> {
    if (!idempotencyKey) throw new InvalidInputError('header Idempotency-Key é obrigatório');
    const input = asObject(body);

    const command: SubmitWagerCommand = {
      idempotencyKey,
      providerId: input.providerId as string,
      externalTransactionId: input.externalTransactionId as string,
      playerId: input.playerId as string,
      walletId: input.walletId as string,
      roundId: input.roundId as string,
      gameId: input.gameId as string,
      kind: input.kind as string,
      money: input.money as SubmitWagerCommand['money'],
      referenceExternalTransactionId: optionalText(input.referenceExternalTransactionId),
    };

    const result = await this.processWager.execute(command, { correlationId: req.correlationId });
    res.status(statusFor(result));
    return result;
  }

  @Get('wagering/transactions/:transactionId')
  async byId(@Param('transactionId') transactionId: string) {
    const id = requireUuid(transactionId, 'transactionId');
    const tx = await this.queries.findTransaction(id);
    if (!tx) throw new TransactionNotFoundError(id);
    return tx;
  }

  @Get('providers/:providerId/wagering/transactions/:externalTransactionId')
  async byExternalId(@Param('providerId') providerId: string, @Param('externalTransactionId') externalId: string) {
    const tx = await this.queries.findTransactionByExternalId(providerId, externalId);
    if (!tx) throw new TransactionNotFoundError(`${providerId}/${externalId}`);
    return tx;
  }
}
