import { WagerTransactionProcessed, WalletBalanceChanged } from '../domain/events/wallet-events';
import { InvalidInputError } from './errors';
import { Money, type MoneyProps } from '../domain/money';
import { OutboxMessage } from '../domain/outbox-message';
import { WagerTransaction } from '../domain/wager-transaction';
import { Wallet } from '../domain/wallet';
import { systemClock, type Clock } from './ports/clock';
import type { WalletStore } from './ports/wallet-store';
import { requireUuid } from './validation';

export interface CreateWalletCommand {
  playerId: string;
  initialBalance: MoneyProps;
}

export interface WalletView {
  id: string;
  playerId: string;
  balance: MoneyProps;
  version: number;
}

export class CreateWallet {
  constructor(
    private readonly store: WalletStore,
    private readonly clock: Clock = systemClock,
  ) {}

  async execute(command: CreateWalletCommand, ctx: { correlationId: string }): Promise<WalletView> {
    const playerId = requireUuid(command.playerId, 'playerId');
    if (typeof command.initialBalance !== 'object' || command.initialBalance === null) {
      throw new InvalidInputError('initialBalance é obrigatório');
    }
    const initialBalance = Money.from(command.initialBalance);
    const now = this.clock.now();
    const walletId = Bun.randomUUIDv7();

    const opening = initialBalance.isPositive()
      ? WagerTransaction.createOpening({ walletId, playerId, money: initialBalance, now })
      : undefined;
    const { wallet, openingEntry } = Wallet.open({
      id: walletId,
      playerId,
      initialBalance,
      openingTransactionId: opening?.id ?? '',
      now,
    });

    await this.store.transaction(async (scope) => {
      await scope.insertWallet(wallet); 
      if (opening && openingEntry) {
        opening.markProcessed(undefined, wallet.balance, now);
        await scope.insertTransaction(opening);
        await scope.insertLedgerEntry(openingEntry);
        const eventCtx = { correlationId: ctx.correlationId, now };
        await scope.enqueueOutbox([
          OutboxMessage.enqueue(WagerTransactionProcessed.from(opening, eventCtx)),
          OutboxMessage.enqueue(WalletBalanceChanged.from(wallet, openingEntry, eventCtx)),
        ]);
      }
    });

    return { id: wallet.id, playerId: wallet.playerId, balance: wallet.balance.toJSON(), version: wallet.version };
  }
}
