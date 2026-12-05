import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { Pool } from 'pg';
import { PG_POOL } from './config';
import { migrate } from './db/migrate';
import { WorkerModule } from './worker/worker.module';
import { WorkerService } from './worker/worker.service';

async function bootstrap() {
  const app = await NestFactory.createApplicationContext(WorkerModule);
  app.enableShutdownHooks();
  await migrate(app.get<Pool>(PG_POOL));
  app.get(WorkerService).start();
}
bootstrap();
