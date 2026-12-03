import { ArgumentsHost, Catch, HttpException, Logger, type ExceptionFilter } from '@nestjs/common';
import type { Response } from 'express';
import { DomainError } from '../../domain/domain-error';
import { isTransientInfrastructureError } from '../persistence/transient-errors';
import type { RequestWithCorrelation } from './correlation.middleware';

const STATUS_BY_CODE: Record<string, number> = {
  INVALID_INPUT: 400,
  INVALID_MONEY: 400,
  INVALID_WAGER_TRANSACTION: 400,
  CURRENCY_MISMATCH: 400,
  WALLET_PLAYER_MISMATCH: 400,
  WALLET_NOT_FOUND: 404,
  TRANSACTION_NOT_FOUND: 404,
  WALLET_ALREADY_EXISTS: 409,
  IDEMPOTENCY_CONFLICT: 409,
};

interface HttpError {
  status: number;
  code: string;
  message: string;
}

export function toHttpError(exception: unknown): HttpError {
  if (exception instanceof DomainError) {
    const status = STATUS_BY_CODE[exception.code];
    if (status) return { status, code: exception.code, message: exception.message };
    return { status: 500, code: 'INTERNAL_ERROR', message: 'Erro interno' };
  }
  if (exception instanceof HttpException) {
    const status = exception.getStatus();
    const code = status === 404 ? 'NOT_FOUND' : status < 500 ? 'INVALID_INPUT' : 'INTERNAL_ERROR';
    return { status, code, message: status === 400 ? 'Corpo da requisição inválido' : exception.message };
  }
  if (isTransientInfrastructureError(exception)) {
    return {
      status: 503,
      code: 'TRANSIENT_INFRASTRUCTURE_ERROR',
      message: 'Dependência temporariamente indisponível; reenvie a mesma requisição',
    };
  }
  return { status: 500, code: 'INTERNAL_ERROR', message: 'Erro interno' };
}

@Catch()
export class HttpErrorFilter implements ExceptionFilter {
  private readonly logger = new Logger('HttpErrorFilter');

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<RequestWithCorrelation>();
    const error = toHttpError(exception);

    if (error.status >= 500) {
      this.logger.error(
        { msg: 'request_failed', code: error.code, correlationId: req.correlationId, path: req.path },
        exception instanceof Error ? exception.stack : undefined,
      );
    }
    if (error.status === 503) res.setHeader('Retry-After', '1');
    const correlationId = req.correlationId ?? Bun.randomUUIDv7();
    res.status(error.status).json({ error: { ...error, correlationId } });
  }
}
