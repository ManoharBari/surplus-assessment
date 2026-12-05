import { Module } from '@nestjs/common';
import { DatabaseModule } from './db/database.module';
import { EventsController } from './events/events.controller';

@Module({ imports: [DatabaseModule], controllers: [EventsController] })
export class AppModule {}
