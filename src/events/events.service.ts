import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { isDeepStrictEqual } from 'node:util';
import { Database } from '../db/database.js';
import type { CreateEventDto } from './events.dto.js';

const COLUMNS = `id, type, payload, created_at AS "createdAt"`;

@Injectable()
export class EventsService {
  constructor(private readonly db: Database) {}

  // event + fan-out in one transaction, so there is never one without the other
  async create(dto: CreateEventDto, idempotencyKey?: string) {
    return this.db.transaction(async (tx) => {
      // blocks on a concurrent insert of the same key, then becomes a no-op
      const inserted = await tx.query(
        `INSERT INTO events (type, payload, idempotency_key)
         VALUES ($1, $2, $3)
         ON CONFLICT (idempotency_key) DO NOTHING
         RETURNING ${COLUMNS}`,
        [dto.type, JSON.stringify(dto.payload), idempotencyKey ?? null],
      );

      if (inserted.rowCount === 0) {
        const existing = await tx.query(
          `SELECT ${COLUMNS},
                  (SELECT count(*)::int FROM deliveries WHERE event_id = events.id) AS deliveries
           FROM events
           WHERE idempotency_key = $1`,
          [idempotencyKey],
        );
        const event = existing.rows[0];
        if (
          event.type !== dto.type ||
          !isDeepStrictEqual(event.payload, dto.payload)
        ) {
          throw new ConflictException(
            'This Idempotency-Key was already used for a different event',
          );
        }
        return { event, replayed: true };
      }

      const event = inserted.rows[0];
      const queued = await tx.query(
        `INSERT INTO deliveries (event_id, endpoint_id)
         SELECT $1, id
         FROM endpoints
         WHERE enabled AND (event_types = '{}' OR $2 = ANY (event_types))`,
        [event.id, dto.type],
      );
      return {
        event: { ...event, deliveries: queued.rowCount },
        replayed: false,
      };
    });
  }

  async get(id: string) {
    const event = await this.db.query(
      `SELECT ${COLUMNS} FROM events WHERE id = $1`,
      [id],
    );
    if (event.rowCount === 0) throw new NotFoundException();
    const deliveries = await this.db.query(
      `SELECT id, endpoint_id AS "endpointId", status, attempt_count AS "attemptCount"
       FROM deliveries
       WHERE event_id = $1
       ORDER BY created_at`,
      [id],
    );
    return { ...event.rows[0], deliveries: deliveries.rows };
  }
}
