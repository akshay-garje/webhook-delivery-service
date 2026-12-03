import {
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { type AppConfig, CONFIG } from '../config.js';
import { Database } from '../db/database.js';
import { retryDelayMs } from './backoff.js';
import { send, type SendResult } from './sender.js';
import { sign } from './signature.js';

interface ClaimedDelivery {
  id: string;
  attempt_count: number;
  url: string;
  secret: string;
  event_id: string;
  type: string;
  payload: unknown;
  event_created_at: Date;
}

// lease = send timeout + this
const LEASE_MARGIN_MS = 30_000;

@Injectable()
export class DeliveryWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(DeliveryWorker.name);
  private timer?: NodeJS.Timeout;
  private inFlight: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(
    private readonly db: Database,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  onApplicationBootstrap(): void {
    if (this.config.workerEnabled) this.schedule(0);
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.inFlight;
  }

  private schedule(delayMs: number): void {
    this.timer = setTimeout(() => {
      this.inFlight = this.poll();
    }, delayMs);
  }

  private async poll(): Promise<void> {
    let claimed = 0;
    try {
      claimed = await this.runOnce();
    } catch (error) {
      this.logger.error('Polling for deliveries failed', error);
    }
    if (this.stopped) return;
    // a full batch usually means more is waiting, so skip the sleep
    this.schedule(
      claimed === this.config.batchSize ? 0 : this.config.pollIntervalMs,
    );
  }

  async runOnce(): Promise<number> {
    const deliveries = await this.claim();
    const outcomes = await Promise.allSettled(
      deliveries.map((delivery) => this.attempt(delivery)),
    );
    for (const outcome of outcomes) {
      // the webhook may have gone out; the lease expires and it is retried
      if (outcome.status === 'rejected') {
        this.logger.error('Recording a delivery result failed', outcome.reason);
      }
    }
    return deliveries.length;
  }

  private async claim(): Promise<ClaimedDelivery[]> {
    const leaseMs = this.config.deliveryTimeoutMs + LEASE_MARGIN_MS;
    const result = await this.db.query<ClaimedDelivery>(
      `WITH due AS (
         SELECT d.id
         FROM deliveries d
         JOIN endpoints e ON e.id = d.endpoint_id
         WHERE d.status = 'pending'
           AND d.next_attempt_at <= now()
           AND (d.locked_until IS NULL OR d.locked_until < now())
           AND e.enabled
         ORDER BY d.next_attempt_at
         LIMIT $1
         FOR UPDATE OF d SKIP LOCKED
       )
       UPDATE deliveries d
       SET locked_until = now() + $2::int * interval '1 millisecond',
           attempt_count = d.attempt_count + 1
       FROM due, endpoints e, events ev
       WHERE d.id = due.id AND e.id = d.endpoint_id AND ev.id = d.event_id
       RETURNING d.id, d.attempt_count, e.url, e.secret,
                 ev.id AS event_id, ev.type, ev.payload,
                 ev.created_at AS event_created_at`,
      [this.config.batchSize, leaseMs],
    );
    return result.rows;
  }

  private async attempt(delivery: ClaimedDelivery): Promise<void> {
    const body = JSON.stringify({
      type: delivery.type,
      timestamp: delivery.event_created_at.toISOString(),
      data: delivery.payload,
    });
    const timestamp = Math.floor(Date.now() / 1000);
    const result = await send(
      delivery.url,
      {
        'content-type': 'application/json',
        'user-agent': 'webhook-delivery-service',
        // event id, not delivery id: stays the same across retries
        'webhook-id': delivery.event_id,
        'webhook-timestamp': String(timestamp),
        'webhook-signature': sign(
          delivery.secret,
          delivery.event_id,
          timestamp,
          body,
        ),
      },
      body,
      {
        timeoutMs: this.config.deliveryTimeoutMs,
        allowPrivateTargets: this.config.allowPrivateTargets,
      },
    );
    await this.record(delivery, result);
  }

  private async record(
    delivery: ClaimedDelivery,
    result: SendResult,
  ): Promise<void> {
    const { id, attempt_count: attempt } = delivery;
    await this.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO delivery_attempts (delivery_id, attempt, status_code, error, duration_ms)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          id,
          attempt,
          result.statusCode ?? null,
          result.error ?? null,
          result.durationMs,
        ],
      );
      // attempt_count doubles as a fencing token. If our lease expired and
      // another worker re-claimed the row, these updates match nothing.
      if (result.ok) {
        await tx.query(
          `UPDATE deliveries
           SET status = 'succeeded', locked_until = NULL, last_error = NULL, completed_at = now()
           WHERE id = $1 AND attempt_count = $2`,
          [id, attempt],
        );
      } else if (attempt >= this.config.maxAttempts) {
        await tx.query(
          `UPDATE deliveries
           SET status = 'failed', locked_until = NULL, last_error = $3, completed_at = now()
           WHERE id = $1 AND attempt_count = $2`,
          [id, attempt, result.error],
        );
      } else {
        const delayMs = retryDelayMs(
          attempt,
          this.config.retryBaseMs,
          this.config.retryMaxMs,
        );
        await tx.query(
          `UPDATE deliveries
           SET locked_until = NULL, last_error = $3,
               next_attempt_at = now() + $4::int * interval '1 millisecond'
           WHERE id = $1 AND attempt_count = $2`,
          [id, attempt, result.error, delayMs],
        );
      }
    });
  }
}
