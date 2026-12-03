import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  Param,
  ParseUUIDPipe,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { ApiKeyGuard } from '../auth/api-key.guard.js';
import { CreateEventDto } from './events.dto.js';
import { EventsService } from './events.service.js';

@Controller('events')
@UseGuards(ApiKeyGuard)
export class EventsController {
  constructor(private readonly events: EventsService) {}

  @Post()
  async create(
    @Body() dto: CreateEventDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Res({ passthrough: true }) response: Response,
  ) {
    if (idempotencyKey !== undefined && idempotencyKey.length > 255) {
      throw new BadRequestException(
        'Idempotency-Key must be 255 characters or fewer',
      );
    }
    const { event, replayed } = await this.events.create(
      dto,
      idempotencyKey || undefined,
    );
    if (replayed) {
      response.status(200).setHeader('Idempotent-Replayed', 'true');
    }
    return event;
  }

  @Get(':id')
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.events.get(id);
  }
}
