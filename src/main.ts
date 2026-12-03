import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { config } from './config';

async function bootstrap() {
  const app = await NestFactory.create(AppModule.forRoot());
  app.enableShutdownHooks(); 
  await app.listen(config.port);
}

void bootstrap();
