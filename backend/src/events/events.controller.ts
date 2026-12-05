import {
  BadRequestException, Body, ConflictException, Controller, Get, HttpCode,
  NotFoundException, Param, Post, Query,
} from '@nestjs/common';
import { z } from 'zod';
import { EventsRepository } from './events.repository';

const webhookSchema = z
  .object({
    eventId: z.string().min(1).max(255),
    type: z.string().min(1).max(255),
    data: z.object({ orderId: z.string().min(1).max(255) }).passthrough(),
  })
  .passthrough();

@Controller()
export class EventsController {
  constructor(private readonly repo: EventsRepository) {}

  @Post('webhooks')
  @HttpCode(202)
  async ingest(@Body() body: unknown) {
    const parsed = webhookSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({ message: 'Invalid webhook payload', issues: parsed.error.flatten() });
    }
    // Persist the ORIGINAL body (first delivery wins), then acknowledge.
    const { inserted, status } = await this.repo.ingest(parsed.data);
    return { eventId: parsed.data.eventId, status, duplicate: !inserted };
  }

  @Get('events')
  list(@Query('limit') limit?: string) {
    const n = Math.min(Math.max(parseInt(limit ?? '200', 10) || 200, 1), 1000);
    return this.repo.list(n);
  }

  @Get('events/:id')
  async get(@Param('id') id: string) {
    const ev = await this.repo.get(id);
    if (!ev) throw new NotFoundException('Event not found');
    return ev;
  }

  @Post('events/:id/retry')
  @HttpCode(202)
  async retry(@Param('id') id: string) {
    const r = await this.repo.manualRetry(id);
    if (r === 'not_found') throw new NotFoundException('Event not found');
    if (r === 'not_failed') throw new ConflictException('Only permanently failed events can be retried');
    return { eventId: id, status: 'pending' };
  }

  @Get('stats')
  stats() {
    return this.repo.stats();
  }

  @Get('health')
  health() {
    return { ok: true };
  }
}
