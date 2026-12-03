import { Controller, Get, Inject, Res } from '@nestjs/common';
import type { Response } from 'express';
import { PrometheusMetrics } from '../observability/prometheus-metrics';
import { Public } from './auth/provider-identity';

@Public()
@Controller('metrics')
export class MetricsController {
  constructor(@Inject(PrometheusMetrics) private readonly metrics: PrometheusMetrics) {}

  @Get()
  async scrape(@Res() res: Response): Promise<void> {
    res.setHeader('Content-Type', this.metrics.registry.contentType);
    res.send(await this.metrics.registry.metrics());
  }
}
