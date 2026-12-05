import { Module } from '@nestjs/common';
import { DatabaseModule } from '../db/database.module';
import { Processor } from './processor';
import { WorkerService } from './worker.service';

@Module({ imports: [DatabaseModule], providers: [Processor, WorkerService] })
export class WorkerModule {}
