import { CurrencyMismatchError, InsufficientBalanceError, InvalidMoneyError } from './domain-error';
import { Money } from './money';
import { LedgerDirection, WalletLedgerEntry } from './wallet-ledger-entry';

export interface WalletState {
  id: string;
  playerId: string;
  currency: string;
  balance: Money;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface OpenWalletProps {
  id: string;
  playerId: string;
  initialBalance: Money;
  openingTransactionId: string;
  now: Date;
}

export interface OpenWalletResult {
  wallet: Wallet;
  openingEntry?: WalletLedgerEntry;
}

export class Wallet {
  private constructor(
    public readonly id: string,
    public readonly playerId: string,
    public readonly currency: string,
    private _balance: Money,
    private _version: number,
    public readonly createdAt: Date,
    private _updatedAt: Date,
  ) {}

  static open(props: OpenWalletProps): OpenWalletResult {
    const { initialBalance, now } = props;
    if (initialBalance.isNegative()) {
      throw new InvalidMoneyError('saldo inicial não pode ser negativo');
    }

    const wallet = new Wallet(props.id, props.playerId, initialBalance.currency, initialBalance, 1, now, now);

    if (initialBalance.isZero()) {
      return { wallet };
    }

    const openingEntry = WalletLedgerEntry.create({
      walletId: wallet.id,
      transactionId: props.openingTransactionId,
      direction: LedgerDirection.Credit,
      money: initialBalance,
      balanceBefore: Money.zero(wallet.currency),
      balanceAfter: initialBalance,
      walletVersion: 1,
      createdAt: now,
    });
    return { wallet, openingEntry };
  }

  static rehydrate(state: WalletState): Wallet {
    return new Wallet(
      state.id,
      state.playerId,
      state.currency,
      state.balance,
      state.version,
      state.createdAt,
      state.updatedAt,
    );
  }

  get balance(): Money {
    return this._balance;
  }

  get version(): number {
    return this._version;
  }

  get updatedAt(): Date {
    return this._updatedAt;
  }

  debit(money: Money, transactionId: string, now: Date): WalletLedgerEntry {
    this.assertMovementAmount(money);
    if (this._balance.isLessThan(money)) {
      throw new InsufficientBalanceError(this.id, this._balance.toString(), money.toString());
    }
    return this.apply(LedgerDirection.Debit, money, transactionId, now);
  }

  credit(money: Money, transactionId: string, now: Date): WalletLedgerEntry {
    this.assertMovementAmount(money);
    return this.apply(LedgerDirection.Credit, money, transactionId, now);
  }

  private apply(direction: LedgerDirection, money: Money, transactionId: string, now: Date): WalletLedgerEntry {
    const before = this._balance;
    const after = direction === LedgerDirection.Credit ? before.add(money) : before.subtract(money);

    const entry = WalletLedgerEntry.create({
      walletId: this.id,
      transactionId,
      direction,
      money,
      balanceBefore: before,
      balanceAfter: after,
      walletVersion: this._version + 1,
      createdAt: now,
    });

    this._balance = after;
    this._version += 1;
    this._updatedAt = now;
    return entry;
  }

  private assertMovementAmount(money: Money): void {
    this.assertSameCurrency(money);
    if (!money.isPositive()) {
      throw new InvalidMoneyError(`valor da movimentação deve ser positivo (recebido ${money.toString()})`);
    }
  }

  private assertSameCurrency(money: Money): void {
    if (money.currency !== this.currency) {
      throw new CurrencyMismatchError(this.currency, money.currency);
    }
  }
}