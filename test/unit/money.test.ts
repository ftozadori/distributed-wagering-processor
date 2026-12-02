import { describe, expect, test } from 'bun:test';
import { Money } from '../../src/domain/money';
import { CurrencyMismatchError, InvalidMoneyError } from '../../src/domain/domain-error';

const brl = (amount: string) => Money.from({ amount, currency: 'BRL' });

describe('Money', () => {
  describe('criação e validação', () => {
    test('aceita decimal com exatamente 2 casas', () => {
      expect(brl('25.00').toJSON()).toEqual({ amount: '25.00', currency: 'BRL' });
      expect(brl('0.00').isZero()).toBe(true);
    });

    test.each([
      ['', 'string vazia'],
      ['abc', 'não numérico'],
      ['NaN', 'NaN'],
      ['Infinity', 'Infinity'],
      ['1e3', 'notação científica'],
      ['25', 'sem casas decimais'],
      ['25.5', 'só 1 casa decimal'],
      ['25.123', 'mais de 2 casas decimais'],
      ['-10.00', 'negativo'],
      ['025.00', 'zero à esquerda'],
      [' 25.00', 'espaço'],
    ])('rejeita "%s" (%s)', (amount) => {
      expect(() => brl(amount)).toThrow(InvalidMoneyError);
    });

    test('rejeita amount que não é string (ex.: number)', () => {
      expect(() => Money.from({ amount: 25 as unknown as string, currency: 'BRL' })).toThrow(InvalidMoneyError);
    });

    test.each(['brl', 'BR', 'BRLL', ''])('rejeita moeda inválida "%s"', (currency) => {
      expect(() => Money.from({ amount: '1.00', currency })).toThrow(InvalidMoneyError);
    });
  });

  describe('aritmética exata', () => {
    test('0.10 + 0.20 é exatamente 0.30 (bug do float)', () => {
      expect(brl('0.10').add(brl('0.20')).equals(brl('0.30'))).toBe(true);
    });

    test('valores grandes não perdem precisão', () => {
      const big = brl('999999999999999999.99');
      expect(big.subtract(brl('0.01')).toJSON().amount).toBe('999999999999999999.98');
    });

    test('subtract pode ficar negativo (o domínio decide se aceita)', () => {
      const result = brl('20.00').subtract(brl('80.00'));
      expect(result.isNegative()).toBe(true);
      expect(result.toJSON().amount).toBe('-60.00');
    });

    test('negate inverte o sinal', () => {
      expect(brl('5.00').negate().toJSON().amount).toBe('-5.00');
    });

    test('é imutável: operações retornam nova instância', () => {
      const a = brl('10.00');
      const b = a.add(brl('5.00'));
      expect(a.toJSON().amount).toBe('10.00'); 
      expect(b.toJSON().amount).toBe('15.00');
      expect(b).not.toBe(a);                   
    });

    test('comparações', () => {
      expect(brl('1.00').isLessThan(brl('2.00'))).toBe(true);
      expect(brl('2.00').isLessThan(brl('1.00'))).toBe(false);
      expect(brl('1.00').isPositive()).toBe(true);
      expect(Money.zero('BRL').isPositive()).toBe(false);
    });
  });

  describe('conflito de moeda', () => {
    const usd = Money.from({ amount: '1.00', currency: 'USD' });

    test('add/subtract/isLessThan entre moedas diferentes lançam erro', () => {
      expect(() => brl('1.00').add(usd)).toThrow(CurrencyMismatchError);
      expect(() => brl('1.00').subtract(usd)).toThrow(CurrencyMismatchError);
      expect(() => brl('1.00').isLessThan(usd)).toThrow(CurrencyMismatchError);
    });

    test('equals com moeda diferente é false (não lança)', () => {
      expect(brl('1.00').equals(usd)).toBe(false);
    });
  });

  test('serializa com escala fixa de 2 casas', () => {
    expect(JSON.stringify(brl('7.50'))).toBe('{"amount":"7.50","currency":"BRL"}');
    expect(brl('7.50').toString()).toBe('7.50 BRL');
  });
});