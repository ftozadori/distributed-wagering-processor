import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Req } from '@nestjs/common';
import { CreateWallet, type CreateWalletCommand } from '../../application/create-wallet';
import { WalletNotFoundError } from '../../application/errors';
import type { WalletQueries } from '../../application/ports/wallet-queries';
import { ReconcileWallet } from '../../application/reconcile-wallet';
import { requireUuid } from '../../application/validation';
import { WALLET_QUERIES } from '../tokens';
import type { RequestWithCorrelation } from './correlation.middleware';
import { asObject, decodeCursor, encodeCursor, parseLimit } from './request-helpers';

@Controller('wallets')
export class WalletsController {
  constructor(
    @Inject(CreateWallet) private readonly createWallet: CreateWallet,
    @Inject(ReconcileWallet) private readonly reconcileWallet: ReconcileWallet,
    @Inject(WALLET_QUERIES) private readonly queries: WalletQueries,
  ) {}

  @Post()
  @HttpCode(201)
  create(@Body() body: unknown, @Req() req: RequestWithCorrelation) {
    const input = asObject(body);
    return this.createWallet.execute(input as unknown as CreateWalletCommand, { correlationId: req.correlationId });
  }

  @Get(':walletId')
  async get(@Param('walletId') walletId: string) {
    const id = requireUuid(walletId, 'walletId');
    const wallet = await this.queries.findWallet(id);
    if (!wallet) throw new WalletNotFoundError(id);
    return wallet;
  }

  @Get(':walletId/ledger')
  async ledger(
    @Param('walletId') walletId: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ) {
    const id = requireUuid(walletId, 'walletId');
    const afterSeq = decodeCursor(cursor);
    const pageSize = parseLimit(limit);
    if (!(await this.queries.findWallet(id))) throw new WalletNotFoundError(id);

    const page = await this.queries.listLedger(id, afterSeq, pageSize);
    return {
      items: page.items,
      nextCursor: page.hasMore && page.lastSeq ? encodeCursor(page.lastSeq) : null,
    };
  }

  @Post(':walletId/reconciliation')
  @HttpCode(200)
  reconcile(@Param('walletId') walletId: string) {
    return this.reconcileWallet.execute(walletId);
  }
}
