import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Database } from '../db/database.js';
import type { ListDeliveriesQuery } from './deliveries.dto.js';

const COLUMNS = `id, event_id AS "eventId", endpoint_id AS "endpointId", status,
  attempt_count AS "attemptCount", next_attempt_at AS "nextAttemptAt",
  last_error AS "lastError", created_at AS "createdAt", completed_at AS "completedAt"`;

@Injectable()
export class DeliveriesService {
  constructor(private readonly db: Database) {}

  async list(query: ListDeliveriesQuery) {
    const result = await this.db.query(
      `SELECT ${COLUMNS}
       FROM deliveries
       WHERE ($1::text IS NULL OR status = $1)
         AND ($2::uuid IS NULL OR endpoint_id = $2)
         AND ($3::uuid IS NULL OR event_id = $3)
       ORDER BY created_at DESC
       LIMIT $4`,
      [
        query.status ?? null,
        query.endpointId ?? null,
        query.eventId ?? null,
        query.limit ?? 50,
      ],
    );
    return result.rows;
  }

  async get(id: string) {
    const delivery = await this.db.query(
      `SELECT ${COLUMNS} FROM deliveries WHERE id = $1`,
      [id],
    );
    if (delivery.rowCount === 0) throw new NotFoundException();
    const attempts = await this.db.query(
      `SELECT attempt, status_code AS "statusCode", error,
              duration_ms AS "durationMs", created_at AS "createdAt"
       FROM delivery_attempts
       WHERE delivery_id = $1
       ORDER BY id`,
      [id],
    );
    return { ...delivery.rows[0], attempts: attempts.rows };
  }

  async replay(id: string) {
    const result = await this.db.query(
      `UPDATE deliveries
       SET status = 'pending', attempt_count = 0, next_attempt_at = now(),
           locked_until = NULL, completed_at = NULL
       WHERE id = $1 AND status <> 'pending'
       RETURNING ${COLUMNS}`,
      [id],
    );
    if (result.rowCount === 0) {
      await this.get(id);
      throw new ConflictException('This delivery is still in progress');
    }
    return result.rows[0];
  }
}
