import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { type AppConfig, CONFIG } from '../config.js';
import { Database } from '../db/database.js';
import { assertPublicUrl } from '../deliveries/address-guard.js';
import { generateSecret } from '../deliveries/signature.js';
import type { CreateEndpointDto } from './endpoints.dto.js';

// no secret here: it is only returned from create()
const COLUMNS = `id, url, description, event_types AS "eventTypes", enabled, created_at AS "createdAt"`;

@Injectable()
export class EndpointsService {
  constructor(
    private readonly db: Database,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  async create(dto: CreateEndpointDto) {
    if (!this.config.allowPrivateTargets) {
      try {
        await assertPublicUrl(dto.url);
      } catch (error) {
        throw new BadRequestException(
          `This URL cannot be used: ${(error as Error).message}`,
        );
      }
    }
    const result = await this.db.query(
      `INSERT INTO endpoints (url, description, event_types, secret)
       VALUES ($1, $2, $3, $4)
       RETURNING ${COLUMNS}, secret`,
      [dto.url, dto.description ?? '', dto.eventTypes ?? [], generateSecret()],
    );
    return result.rows[0];
  }

  async list() {
    const result = await this.db.query(
      `SELECT ${COLUMNS} FROM endpoints ORDER BY created_at DESC`,
    );
    return result.rows;
  }

  async setEnabled(id: string, enabled: boolean) {
    const result = await this.db.query(
      `UPDATE endpoints SET enabled = $2 WHERE id = $1 RETURNING ${COLUMNS}`,
      [id, enabled],
    );
    if (result.rowCount === 0) throw new NotFoundException();
    return result.rows[0];
  }

  async remove(id: string): Promise<void> {
    const result = await this.db.query('DELETE FROM endpoints WHERE id = $1', [
      id,
    ]);
    if (result.rowCount === 0) throw new NotFoundException();
  }
}
