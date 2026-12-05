import { Global, Inject, Module, OnApplicationShutdown } from '@nestjs/common';
import { Pool } from 'pg';
import { AppConfig, CONFIG, PG_POOL, loadConfig } from '../config';
import { EventsRepository } from '../events/events.repository';

@Global()
@Module({
  providers: [
    { provide: CONFIG, useFactory: () => loadConfig() },
    {
      provide: PG_POOL,
      inject: [CONFIG],
      useFactory: (cfg: AppConfig) =>
        new Pool({ connectionString: cfg.databaseUrl, max: 10 }),
    },
    EventsRepository,
  ],
  exports: [CONFIG, PG_POOL, EventsRepository],
})
export class DatabaseModule implements OnApplicationShutdown {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}
  async onApplicationShutdown() {
    await this.pool.end();
  }
}
