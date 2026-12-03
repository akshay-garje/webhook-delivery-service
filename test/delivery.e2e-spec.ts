import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { Webhook } from 'standardwebhooks';
import request from 'supertest';
import type { AppConfig } from '../src/config.js';
import { Database } from '../src/db/database.js';
import { DeliveryWorker } from '../src/deliveries/delivery-worker.js';
import { generateSecret } from '../src/deliveries/signature.js';
import {
  type Receiver,
  sleep,
  startApp,
  startReceiver,
  TEST_DATABASE_URL,
  testConfig,
} from './helpers.js';

describe('webhook delivery', () => {
  const apps: INestApplication[] = [];
  const receivers: Receiver[] = [];
  const cleanups: Array<() => Promise<void>> = [];
  let app: INestApplication;
  let db: Database;
  let worker: DeliveryWorker;

  async function boot(overrides: Partial<AppConfig> = {}) {
    const instance = await startApp(overrides);
    apps.push(instance);
    return instance;
  }
  async function receiver(...args: Parameters<typeof startReceiver>) {
    const instance = await startReceiver(...args);
    receivers.push(instance);
    return instance;
  }
  async function use(instance: INestApplication) {
    app = instance;
    db = app.get(Database);
    worker = app.get(DeliveryWorker);
  }

  const api = () => request(app.getHttpServer());
  const auth = ['Authorization', `Bearer ${testConfig.apiKey}`] as const;

  async function createEndpoint(url: string, eventTypes?: string[]) {
    const response = await api()
      .post('/endpoints')
      .set(...auth)
      .send({ url, eventTypes })
      .expect(201);
    return response.body as { id: string; secret: string };
  }
  function sendEvent(type: string, payload: object, idempotencyKey?: string) {
    const call = api()
      .post('/events')
      .set(...auth);
    if (idempotencyKey) void call.set('Idempotency-Key', idempotencyKey);
    return call.send({ type, payload });
  }
  async function deliveriesOf(eventId: string) {
    const response = await api()
      .get(`/events/${eventId}`)
      .set(...auth)
      .expect(200);
    return response.body.deliveries as Array<{ id: string; status: string }>;
  }
  async function getDelivery(id: string) {
    const response = await api()
      .get(`/deliveries/${id}`)
      .set(...auth)
      .expect(200);
    return response.body;
  }
  async function settle(deliveryId: string) {
    for (let round = 0; round < 100; round += 1) {
      await worker.runOnce();
      const delivery = await getDelivery(deliveryId);
      if (delivery.status !== 'pending') return delivery;
      await sleep(10);
    }
    throw new Error(`Delivery ${deliveryId} is still pending`);
  }
  async function drain(instance: DeliveryWorker) {
    while ((await instance.runOnce()) > 0);
  }

  beforeEach(async () => {
    await use(await boot());
    await db.query('TRUNCATE endpoints, events CASCADE');
  });

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
    await Promise.all(receivers.splice(0).map((r) => r.close()));
    await Promise.all(apps.splice(0).map((a) => a.close()));
  });

  it('delivers an event with a signature the receiver can verify', async () => {
    const target = await receiver();
    const endpoint = await createEndpoint(target.url);

    const event = (await sendEvent('order.paid', { orderId: 42 }).expect(201))
      .body;
    expect(event.deliveries).toBe(1);
    const [queued] = await deliveriesOf(event.id);
    const delivery = await settle(queued.id);

    expect(delivery.status).toBe('succeeded');
    expect(delivery.attempts).toHaveLength(1);
    expect(delivery.attempts[0].statusCode).toBe(200);

    expect(target.requests).toHaveLength(1);
    const { headers, body } = target.requests[0];
    expect(headers['webhook-id']).toBe(event.id);
    const verified = new Webhook(endpoint.secret).verify(
      body,
      headers as Record<string, string>,
    );
    expect(verified).toMatchObject({
      type: 'order.paid',
      data: { orderId: 42 },
    });
  });

  it('sends an event only to the endpoints subscribed to its type', async () => {
    const orders = await receiver();
    const refunds = await receiver();
    const everything = await receiver();
    await createEndpoint(orders.url, ['order.paid']);
    await createEndpoint(refunds.url, ['refund.created']);
    await createEndpoint(everything.url);

    const event = (await sendEvent('order.paid', {}).expect(201)).body;
    expect(event.deliveries).toBe(2);
    await drain(worker);

    expect(orders.requests).toHaveLength(1);
    expect(refunds.requests).toHaveLength(0);
    expect(everything.requests).toHaveLength(1);
  });

  it('treats a repeated Idempotency-Key as the same event', async () => {
    const target = await receiver();
    await createEndpoint(target.url);

    const first = await sendEvent('order.paid', { orderId: 1 }, 'key-1').expect(
      201,
    );
    const again = await sendEvent('order.paid', { orderId: 1 }, 'key-1').expect(
      200,
    );
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.body.id).toBe(first.body.id);
    expect(again.body.deliveries).toBe(1);

    await drain(worker);
    expect(target.requests).toHaveLength(1);

    // same key, different body
    await sendEvent('order.paid', { orderId: 2 }, 'key-1').expect(409);
  });

  it('creates one event when the same key arrives several times at once', async () => {
    const target = await receiver();
    await createEndpoint(target.url);

    const responses = await Promise.all(
      Array.from({ length: 8 }, () =>
        sendEvent('order.paid', { orderId: 7 }, 'burst'),
      ),
    );

    expect(responses.filter((r) => r.status === 201)).toHaveLength(1);
    expect(responses.filter((r) => r.status === 200)).toHaveLength(7);
    expect(new Set(responses.map((r) => r.body.id)).size).toBe(1);
    await drain(worker);
    expect(target.requests).toHaveLength(1);
  });

  it('retries after failures and stops once the receiver accepts', async () => {
    const target = await receiver((n) => (n < 3 ? 500 : 200));
    await createEndpoint(target.url);
    const event = (await sendEvent('order.paid', {}).expect(201)).body;
    const [queued] = await deliveriesOf(event.id);

    const delivery = await settle(queued.id);

    expect(delivery.status).toBe('succeeded');
    expect(delivery.attempts.map((a: any) => a.statusCode)).toEqual([
      500, 500, 200,
    ]);
    expect(
      new Set(target.requests.map((r) => r.headers['webhook-id'])),
    ).toEqual(new Set([event.id]));
  });

  it('gives up after the maximum number of attempts, and can be replayed', async () => {
    let healthy = false;
    const target = await receiver(() => (healthy ? 200 : 503));
    await createEndpoint(target.url);
    const event = (await sendEvent('order.paid', {}).expect(201)).body;
    const [queued] = await deliveriesOf(event.id);

    const failed = await settle(queued.id);
    expect(failed.status).toBe('failed');
    expect(failed.lastError).toBe('HTTP 503');
    expect(failed.attempts).toHaveLength(testConfig.maxAttempts);
    expect(await worker.runOnce()).toBe(0);

    const listed = await api()
      .get('/deliveries?status=failed')
      .set(...auth)
      .expect(200);
    expect(listed.body.map((d: any) => d.id)).toEqual([queued.id]);

    healthy = true;
    await api()
      .post(`/deliveries/${queued.id}/replay`)
      .set(...auth)
      .expect(200);
    const replayed = await settle(queued.id);
    expect(replayed.status).toBe('succeeded');
    expect(replayed.attempts).toHaveLength(testConfig.maxAttempts + 1);

    // not while it is pending
    await db.query(`UPDATE deliveries SET status = 'pending' WHERE id = $1`, [
      queued.id,
    ]);
    await api()
      .post(`/deliveries/${queued.id}/replay`)
      .set(...auth)
      .expect(409);
  });

  it('counts a receiver that does not answer in time as a failed attempt', async () => {
    await use(await boot({ deliveryTimeoutMs: 150, maxAttempts: 1 }));
    const target = await receiver(() => 'hang');
    await createEndpoint(target.url);
    const event = (await sendEvent('order.paid', {}).expect(201)).body;
    const [queued] = await deliveriesOf(event.id);

    const delivery = await settle(queued.id);

    expect(delivery.status).toBe('failed');
    expect(delivery.lastError).toBe('No response within 150 ms');
    expect(delivery.attempts[0].statusCode).toBeNull();
  });

  it('records a refused connection as a failed attempt', async () => {
    const target = await receiver();
    await createEndpoint(target.url);
    await target.close();
    const event = (await sendEvent('order.paid', {}).expect(201)).body;
    const [queued] = await deliveriesOf(event.id);

    const delivery = await settle(queued.id);

    expect(delivery.status).toBe('failed');
    expect(delivery.lastError).toContain('ECONNREFUSED');
  });

  it('sends each delivery once when two workers run at the same time', async () => {
    const second = (await boot()).get(DeliveryWorker);
    const target = await receiver();
    await createEndpoint(target.url);
    const ids: string[] = [];
    for (let n = 0; n < 40; n += 1) {
      ids.push((await sendEvent('order.paid', { n }).expect(201)).body.id);
    }

    await Promise.all([drain(worker), drain(second)]);

    const received = target.requests.map((r) => r.headers['webhook-id']);
    expect(received).toHaveLength(40);
    expect(new Set(received)).toEqual(new Set(ids));
    const counts = await db.query(
      `SELECT DISTINCT status, attempt_count FROM deliveries`,
    );
    expect(counts.rows).toEqual([{ status: 'succeeded', attempt_count: 1 }]);
  });

  it('skips deliveries another worker is claiming, without waiting for it', async () => {
    const target = await receiver();
    await createEndpoint(target.url);
    for (let n = 0; n < 15; n += 1) {
      await sendEvent('order.paid', { n }).expect(201);
    }

    // a second worker mid-claim: row locks on the 5 oldest, not committed
    const other = new pg.Client({ connectionString: TEST_DATABASE_URL });
    await other.connect();
    cleanups.push(async () => {
      await other.query('ROLLBACK');
      await other.end();
    });
    await other.query('BEGIN');
    const held = await other.query<{ event_id: string }>(
      `SELECT event_id FROM deliveries ORDER BY next_attempt_at LIMIT 5 FOR UPDATE`,
    );
    const heldIds = held.rows.map((row) => row.event_id);

    expect(await worker.runOnce()).toBe(10);
    const sent = target.requests.map((r) => r.headers['webhook-id']);
    expect(sent).toHaveLength(10);
    expect(sent.filter((id) => heldIds.includes(id as string))).toEqual([]);

    await other.query('ROLLBACK');
    await drain(worker);
    expect(target.requests).toHaveLength(15);
    expect(
      new Set(target.requests.map((r) => r.headers['webhook-id'])).size,
    ).toBe(15);
  });

  it('picks up a delivery again when the worker that claimed it died', async () => {
    const target = await receiver();
    await createEndpoint(target.url);
    const event = (await sendEvent('order.paid', {}).expect(201)).body;
    const [queued] = await deliveriesOf(event.id);

    // leased by another worker
    await db.query(
      `UPDATE deliveries SET attempt_count = 1, locked_until = now() + interval '1 hour'`,
    );
    expect(await worker.runOnce()).toBe(0);
    expect(target.requests).toHaveLength(0);

    // lease ran out
    await db.query(
      `UPDATE deliveries SET locked_until = now() - interval '1 second'`,
    );
    const delivery = await settle(queued.id);
    expect(delivery.status).toBe('succeeded');
    expect(delivery.attemptCount).toBe(2);
    expect(target.requests).toHaveLength(1);
  });

  it('ignores a result that arrives after another worker took the delivery over', async () => {
    const target = await receiver(async () => {
      // lease expires mid-request and another worker re-claims the row
      await db.query(
        `UPDATE deliveries SET attempt_count = 2, locked_until = now() + interval '1 hour'`,
      );
      return 500;
    });
    await createEndpoint(target.url);
    const event = (await sendEvent('order.paid', {}).expect(201)).body;
    const [queued] = await deliveriesOf(event.id);

    await worker.runOnce();

    const { rows } = await db.query(
      `SELECT status, attempt_count, last_error, locked_until > now() AS claimed FROM deliveries`,
    );
    expect(rows).toEqual([
      { status: 'pending', attempt_count: 2, last_error: null, claimed: true },
    ]);
    expect((await getDelivery(queued.id)).attempts).toHaveLength(1);
  });

  it('holds deliveries for a disabled endpoint until it is enabled again', async () => {
    const target = await receiver();
    const endpoint = await createEndpoint(target.url);
    const event = (await sendEvent('order.paid', {}).expect(201)).body;

    await api()
      .patch(`/endpoints/${endpoint.id}`)
      .set(...auth)
      .send({ enabled: false })
      .expect(200);
    expect(await worker.runOnce()).toBe(0);
    expect(
      (await sendEvent('order.paid', {}).expect(201)).body.deliveries,
    ).toBe(0);

    await api()
      .patch(`/endpoints/${endpoint.id}`)
      .set(...auth)
      .send({ enabled: true })
      .expect(200);
    await drain(worker);
    expect(target.requests.map((r) => r.headers['webhook-id'])).toEqual([
      event.id,
    ]);
  });

  describe('when private addresses are not allowed', () => {
    beforeEach(async () => {
      await use(await boot({ allowPrivateTargets: false, maxAttempts: 1 }));
    });

    it('refuses to register an endpoint on a private or local address', async () => {
      for (const url of [
        'http://127.0.0.1:8080/hook',
        'http://localhost:8080/hook',
        'http://169.254.169.254/latest/meta-data',
        'http://[::1]:8080/hook',
      ]) {
        const response = await api()
          .post('/endpoints')
          .set(...auth)
          .send({ url });
        expect(response.status, url).toBe(400);
      }
    });

    it('refuses to connect even if such an endpoint is already stored', async () => {
      const target = await receiver();
      for (const host of ['127.0.0.1', 'localhost']) {
        await db.query(`INSERT INTO endpoints (url, secret) VALUES ($1, $2)`, [
          `http://${host}:${target.port}/hook`,
          generateSecret(),
        ]);
      }
      const event = (await sendEvent('order.paid', {}).expect(201)).body;
      expect(event.deliveries).toBe(2);

      await drain(worker);

      expect(target.requests).toHaveLength(0);
      for (const { id } of await deliveriesOf(event.id)) {
        const delivery = await getDelivery(id);
        expect(delivery.status).toBe('failed');
        expect(delivery.lastError).toMatch(/is a private or local address$/);
      }
    });
  });

  it('requires the API key on everything except the health check', async () => {
    await api().get('/endpoints').expect(401);
    await api()
      .get('/endpoints')
      .set('Authorization', 'Bearer wrong')
      .expect(401);
    await api().post('/events').send({ type: 'x', payload: {} }).expect(401);
    await api().get('/deliveries').expect(401);
    await api().get('/health').expect(200, { status: 'ok' });
  });

  it('rejects malformed requests', async () => {
    const post = (path: string, body: object) =>
      api()
        .post(path)
        .set(...auth)
        .send(body);
    await post('/events', { type: 'order.paid', payload: 'text' }).expect(400);
    await post('/events', { type: '', payload: {} }).expect(400);
    await post('/events', { type: 'x', payload: {}, extra: 1 }).expect(400);
    await post('/endpoints', { url: 'ftp://example.com/hook' }).expect(400);
    await api()
      .get('/deliveries?status=unknown')
      .set(...auth)
      .expect(400);
    await api()
      .get('/deliveries/not-a-uuid')
      .set(...auth)
      .expect(400);
    await api()
      .get('/deliveries/7b0e3c1e-58a5-4a52-9d1c-3f1f5f0a6c11')
      .set(...auth)
      .expect(404);
  });
});
