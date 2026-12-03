import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { config } from './config';
import { JsonLogger } from './infrastructure/observability/json-logger';

async function bootstrap() {
  const app = await NestFactory.create(AppModule.forRoot(), { logger: new JsonLogger(), bufferLogs: true });
  app.enableShutdownHooks();
  await app.listen(config.port);
}

void bootstrap();
