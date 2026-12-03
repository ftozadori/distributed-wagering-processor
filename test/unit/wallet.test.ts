import { describe, expect, test } from 'bun:test';
import { Money } from '../../src/domain/money';
import { Wallet } from '../../src/domain/wallet';
import { LedgerDirection, WalletLedgerEntry } from '../../src/domain/wallet-ledger-entry';
import {
  CurrencyMismatchError,
  InsufficientBalanceError,
  InvalidLedgerEntryError,
  InvalidMoneyError,
} from '../../src/domain/domain-error';

const brl = (amount: string) => Money.from({ amount, currency: 'BRL' });
const now = new Date('2026-12-03T10:00:00Z'); // data fixa para teste determinístico

function openWallet(initial = '100.00') {
  return Wallet.open({
    id: 'wallet-1',
    playerId: 'player-1',
    initialBalance: brl(initial),
    openingTransactionId: 'tx-opening',
    now,
  });
}

describe('Wallet', () => {
  describe('open', () => {
    test('nasce com version 1 e lançamento CREDIT de abertura', () => {
      const { wallet, openingEntry } = openWallet('100.00');

      expect(wallet.version).toBe(1);
      expect(wallet.balance.equals(brl('100.00'))).toBe(true);
      expect(wallet.currency).toBe('BRL');
      expect(openingEntry?.direction).toBe(LedgerDirection.Credit);
      expect(openingEntry?.balanceBefore.isZero()).toBe(true);
      expect(openingEntry?.balanceAfter.equals(brl('100.00'))).toBe(true);
      expect(openingEntry?.walletVersion).toBe(1);
    });

    test('saldo inicial zero não gera lançamento', () => {
      const { wallet, openingEntry } = openWallet('0.00');
      expect(wallet.balance.isZero()).toBe(true);
      expect(wallet.version).toBe(1);
      expect(openingEntry).toBeUndefined();
    });
  });

  describe('debit', () => {
    test('debita, sobe a versão e devolve o lançamento', () => {
      const { wallet } = openWallet('100.00');
      const entry = wallet.debit(brl('30.00'), 'tx-1', now);

      expect(wallet.balance.equals(brl('70.00'))).toBe(true);
      expect(wallet.version).toBe(2);
      expect(entry.direction).toBe(LedgerDirection.Debit);
      expect(entry.balanceBefore.equals(brl('100.00'))).toBe(true);
      expect(entry.balanceAfter.equals(brl('70.00'))).toBe(true);
      expect(entry.walletVersion).toBe(2);
      expect(entry.transactionId).toBe('tx-1');
    });

    test('pode zerar o saldo', () => {
      const { wallet } = openWallet('100.00');
      wallet.debit(brl('100.00'), 'tx-1', now);
      expect(wallet.balance.isZero()).toBe(true);
    });

    test('saldo insuficiente lança erro e NÃO altera estado', () => {
      const { wallet } = openWallet('100.00');
      expect(() => wallet.debit(brl('100.01'), 'tx-1', now)).toThrow(InsufficientBalanceError);
      expect(wallet.balance.equals(brl('100.00'))).toBe(true);
      expect(wallet.version).toBe(1);                          
    });

    test('cenário da seção 8 em sequência: 100 - 80 ok, segundo 80 recusado', () => {
      const { wallet } = openWallet('100.00');
      wallet.debit(brl('80.00'), 'tx-1', now);
      expect(() => wallet.debit(brl('80.00'), 'tx-2', now)).toThrow(InsufficientBalanceError);
      expect(wallet.balance.equals(brl('20.00'))).toBe(true);
    });
  });

  describe('credit', () => {
    test('credita, sobe a versão e devolve o lançamento', () => {
      const { wallet } = openWallet('100.00');
      const entry = wallet.credit(brl('50.00'), 'tx-1', now);
      expect(wallet.balance.equals(brl('150.00'))).toBe(true);
      expect(wallet.version).toBe(2);
      expect(entry.direction).toBe(LedgerDirection.Credit);
    });
  });

  describe('validações de movimentação', () => {
    test('moeda diferente da carteira lança erro', () => {
      const { wallet } = openWallet();
      const usd = Money.from({ amount: '1.00', currency: 'USD' });
      expect(() => wallet.debit(usd, 'tx', now)).toThrow(CurrencyMismatchError);
      expect(() => wallet.credit(usd, 'tx', now)).toThrow(CurrencyMismatchError);
      expect(wallet.version).toBe(1);
    });

    test('movimentação de valor zero é recusada', () => {
      const { wallet } = openWallet();
      expect(() => wallet.debit(brl('0.00'), 'tx', now)).toThrow(InvalidMoneyError);
      expect(() => wallet.credit(brl('0.00'), 'tx', now)).toThrow(InvalidMoneyError);
    });
  });

  //invariante saldo == ledger
  test('invariante: saldo == soma dos lançamentos', () => {
    const { wallet, openingEntry } = openWallet('100.00');
    const entries = [openingEntry!];
    entries.push(wallet.debit(brl('25.00'), 'tx-1', now));
    entries.push(wallet.credit(brl('60.00'), 'tx-2', now));
    entries.push(wallet.debit(brl('10.50'), 'tx-3', now));

    const fromLedger = entries.reduce((sum, e) => sum.add(e.signedAmount()), Money.zero('BRL'));
    expect(fromLedger.equals(wallet.balance)).toBe(true);
    expect(wallet.version).toBe(entries.length); 
  });
});

describe('WalletLedgerEntry', () => {
  const base = {
    walletId: 'w',
    transactionId: 't',
    walletVersion: 2,
    createdAt: now,
  };

  test('aceita lançamento com aritmética correta', () => {
    const entry = WalletLedgerEntry.create({
      ...base,
      direction: LedgerDirection.Debit,
      money: brl('10.00'),
      balanceBefore: brl('50.00'),
      balanceAfter: brl('40.00'),
    });
    expect(entry.isBalanced()).toBe(true);
  });

  test('recusa aritmética que não fecha', () => {
    expect(() =>
      WalletLedgerEntry.create({
        ...base,
        direction: LedgerDirection.Credit,
        money: brl('10.00'),
        balanceBefore: brl('50.00'),
        balanceAfter: brl('70.00'),
      }),
    ).toThrow(InvalidLedgerEntryError);
  });

  test('recusa saldo resultante negativo', () => {
    expect(() =>
      WalletLedgerEntry.create({
        ...base,
        direction: LedgerDirection.Debit,
        money: brl('10.00'),
        balanceBefore: brl('5.00'),
        balanceAfter: brl('5.00').subtract(brl('10.00')),
      }),
    ).toThrow(InvalidLedgerEntryError);
  });

  test('recusa valor zero', () => {
    expect(() =>
      WalletLedgerEntry.create({
        ...base,
        direction: LedgerDirection.Credit,
        money: brl('0.00'),
        balanceBefore: brl('5.00'),
        balanceAfter: brl('5.00'),
      }),
    ).toThrow(InvalidLedgerEntryError);
  });

  test('recusa moedas misturadas', () => {
    expect(() =>
      WalletLedgerEntry.create({
        ...base,
        direction: LedgerDirection.Credit,
        money: Money.from({ amount: '1.00', currency: 'USD' }),
        balanceBefore: brl('5.00'),
        balanceAfter: brl('6.00'),
      }),
    ).toThrow(CurrencyMismatchError);
  });

  test('não tem setters: campos são readonly (imutabilidade estrutural)', () => {
    const entry = WalletLedgerEntry.create({
      ...base,
      direction: LedgerDirection.Credit,
      money: brl('1.00'),
      balanceBefore: brl('5.00'),
      balanceAfter: brl('6.00'),
    });
    // @ts-expect-error = "espero que a próxima linha dê erro de compilação".
    entry.balanceAfter = brl('999.00');
  });
});