import { Controller, Get } from '@nestjs/common';
import { Database } from './db/database.js';

@Controller('health')
export class HealthController {
  constructor(private readonly db: Database) {}

  @Get()
  async check() {
    await this.db.query('SELECT 1');
    return { status: 'ok' };
  }
}
