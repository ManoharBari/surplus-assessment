import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { Pool } from 'pg';
import { AppModule } from './app.module';
import { PG_POOL, CONFIG, AppConfig } from './config';
import { migrate } from './db/migrate';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.enableShutdownHooks();
  await migrate(app.get<Pool>(PG_POOL));
  const cfg = app.get<AppConfig>(CONFIG);
  await app.listen(cfg.port, '0.0.0.0');
}
bootstrap();
