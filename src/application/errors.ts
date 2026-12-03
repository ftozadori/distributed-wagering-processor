import { DomainError } from '../domain/domain-error';

export class WalletNotFoundError extends DomainError {
  readonly code = 'WALLET_NOT_FOUND';
  constructor(walletId: string) {
    super(`Carteira ${walletId} não encontrada`);
  }
}

export class WalletAlreadyExistsError extends DomainError {
  readonly code = 'WALLET_ALREADY_EXISTS';
  constructor(playerId: string, currency: string) {
    super(`Jogador ${playerId} já possui carteira em ${currency}`);
  }
}

export class WalletPlayerMismatchError extends DomainError {
  readonly code = 'WALLET_PLAYER_MISMATCH';
  constructor(walletId: string, playerId: string) {
    super(`Carteira ${walletId} não pertence ao jogador ${playerId}`);
  }
}

export class IdempotencyConflictError extends DomainError {
  readonly code = 'IDEMPOTENCY_CONFLICT';
  constructor(idempotencyKey: string) {
    super(`Idempotency key ${idempotencyKey} já foi usada com um payload diferente`);
  }
}

export class DuplicateTransactionError extends Error {
  constructor() {
    super('Transação de aposta duplicada inserida concorrentemente');
    this.name = 'DuplicateTransactionError';
  }
}

export class InvalidInputError extends DomainError {
  readonly code = 'INVALID_INPUT';
  constructor(reason: string) {
    super(`Entrada inválida: ${reason}`);
  }
}

export class TransactionNotFoundError extends DomainError {
  readonly code = 'TRANSACTION_NOT_FOUND';
  constructor(reference: string) {
    super(`Transação ${reference} não encontrada`);
  }
}
