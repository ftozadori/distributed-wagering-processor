import { Injectable, type NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

export type RequestWithCorrelation = Request & { correlationId: string };

@Injectable()
export class CorrelationMiddleware implements NestMiddleware {
  use(req: Request, res: Response, next: NextFunction): void {
    const incoming = req.header('x-correlation-id');
    const correlationId = incoming && incoming.length <= 128 ? incoming : Bun.randomUUIDv7();
    (req as RequestWithCorrelation).correlationId = correlationId;
    res.setHeader('x-correlation-id', correlationId);
    next();
  }
}
