import { Injectable, Logger, type CallHandler, type ExecutionContext, type NestInterceptor } from '@nestjs/common';
import type { Response } from 'express';
import { tap, type Observable } from 'rxjs';
import type { RequestWithCorrelation } from './correlation.middleware';
import { toHttpError } from './http-error.filter';

const pick = (source: unknown, key: string): string | undefined => {
  const value = (source as Record<string, unknown> | undefined)?.[key];
  return typeof value === 'string' ? value : undefined;
};

@Injectable()
export class HttpLoggingInterceptor implements NestInterceptor {
  private readonly logger = new Logger('Http');

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    const req = http.getRequest<RequestWithCorrelation>();
    const res = http.getResponse<Response>();
    const startedAt = performance.now();

    const base = () => ({
      msg: 'http_request',
      method: req.method,
      path: req.path,
      correlationId: req.correlationId,
      walletId: pick(req.params, 'walletId') ?? pick(req.body, 'walletId'),
      providerId: pick(req.params, 'providerId') ?? pick(req.body, 'providerId'),
      durationMs: Math.round(performance.now() - startedAt),
    });

    return next.handle().pipe(
      tap({
        next: (body) => {
          this.logger.log({
            ...base(),
            status: res.statusCode,
            transactionId: pick(body, 'transactionId'),
            outcome: pick(body, 'status'),
            failureCode: pick(body, 'failureCode'),
          });
        },
        error: (error: unknown) => {
          const { status, code } = toHttpError(error);
          this.logger.warn({ ...base(), status, code });
        },
      }),
    );
  }
}
