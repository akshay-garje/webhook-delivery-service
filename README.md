# webhook-delivery-service

[![CI](https://github.com/akshay-garje/webhook-delivery-service/actions/workflows/ci.yml/badge.svg)](https://github.com/akshay-garje/webhook-delivery-service/actions/workflows/ci.yml)

Sends events from your app to other systems over HTTP and keeps retrying until they get there. NestJS, TypeScript, PostgreSQL.

You post an event ("order 42 was paid"), and every endpoint subscribed to that event type gets a signed webhook. If a receiver is down, the delivery is retried with backoff. If it stays down, the delivery ends up as `failed` and can be replayed later.

- retries with exponential backoff and jitter (8 attempts over roughly 12 hours by default)
- idempotency keys on `POST /events`
- signatures compatible with [Standard Webhooks](https://www.standardwebhooks.com)
- safe to run several instances against one database
- deliveries held by a crashed worker are picked up again
- replay for finished deliveries
- refuses to call private or loopback addresses (SSRF)

## How it works

```mermaid
flowchart LR
  app[Your app] -- "POST /events" --> api[API]
  api -- "event + deliveries, one tx" --> db[(PostgreSQL)]
  db -- "claim due rows" --> worker[Worker]
  worker -- "signed POST" --> receiver[Receiver]
  worker -- "attempt result" --> db
```

There is no broker. The `deliveries` table is the queue.

`POST /events` inserts the event and one delivery row per subscribed endpoint in a single transaction. Workers poll for due rows and claim them with `FOR UPDATE SKIP LOCKED`, so they never wait on each other or take the same row. A 2xx finishes the delivery. Anything else schedules the next attempt, or marks it `failed` once attempts run out.

## Running it

Needs Docker and Node 22.12+ (I develop on 24).

```bash
npm install
docker compose up --build -d   # API on :3000, Postgres on :5433
npm run demo
```

The demo starts a receiver that fails twice and then accepts:

```text
Registered endpoint http://host.docker.internal:4000/hook
Sent event caee3548-ae43-4ae6-b328-2b18a60d3739, queued for 1 endpoint. Waiting for delivery:
  receiver: request 1, signature valid, answering 503
  receiver: request 2, signature valid, answering 503
  receiver: request 3, signature valid, answering 200

Delivery succeeded after 3 attempts:
┌─────────┬─────────┬────────────────┬────────────┬────┐
│ (index) │ attempt │ at             │ result     │ ms │
├─────────┼─────────┼────────────────┼────────────┼────┤
│ 0       │ 1       │ '20:40:32.040' │ 'HTTP 503' │ 14 │
│ 1       │ 2       │ '20:40:34.105' │ 'HTTP 503' │ 2  │
│ 2       │ 3       │ '20:40:41.281' │ 'HTTP 200' │ 16 │
└─────────┴─────────┴────────────────┴────────────┴────┘
```

(The compose file uses a 2 second retry base so you don't have to wait. The real default is 15 seconds.)

## API

All routes except `/health` need `Authorization: Bearer $API_KEY`.

| | |
|---|---|
| `POST /endpoints` | Register a URL. The response includes the signing secret, and that is the only time you see it. |
| `GET /endpoints` | List endpoints. |
| `PATCH /endpoints/:id` | `{ "enabled": false }` pauses an endpoint. Queued deliveries wait until it is enabled again. |
| `DELETE /endpoints/:id` | Delete an endpoint and its deliveries. |
| `POST /events` | Create an event. Optional `Idempotency-Key` header. |
| `GET /events/:id` | Event plus the status of each delivery. |
| `GET /deliveries` | Newest first. Filter with `status`, `endpointId`, `eventId`, `limit`. |
| `GET /deliveries/:id` | One delivery with all its attempts. |
| `POST /deliveries/:id/replay` | Queue a finished delivery again. |
| `GET /health` | `{ "status": "ok" }` if the database answers. |

```bash
curl -X POST localhost:3000/endpoints \
  -H "Authorization: Bearer dev-key" -H "Content-Type: application/json" \
  -d '{ "url": "https://example.com/hooks", "eventTypes": ["order.paid"] }'

curl -X POST localhost:3000/events \
  -H "Authorization: Bearer dev-key" -H "Content-Type: application/json" \
  -H "Idempotency-Key: order-42-paid" \
  -d '{ "type": "order.paid", "payload": { "orderId": 42 } }'
```

Leave out `eventTypes` to subscribe to everything.

On idempotency: the first request returns 201. Sending it again with the same key returns 200, the original event and `Idempotent-Replayed: true`. Reusing a key with a different body is a 409.

## Receiving a webhook

```http
POST /hooks
content-type: application/json
user-agent: webhook-delivery-service
webhook-id: c125befc-ed5f-4436-a3fe-4265a190c9d7
webhook-timestamp: 1796330517
webhook-signature: v1,PBkLzNERLau9AElRKXJIjzNetjzR90H1XzF6m9fLzHY=

{"type":"order.paid","timestamp":"2026-12-03T20:41:57.271Z","data":{"orderId":42}}
```

Verify the signature with any [Standard Webhooks library](https://www.standardwebhooks.com/#libraries), or by hand:

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

function isGenuine(secret, headers, rawBody) {
  const key = Buffer.from(secret.replace('whsec_', ''), 'base64');
  const signed = `${headers['webhook-id']}.${headers['webhook-timestamp']}.${rawBody}`;
  const expected = createHmac('sha256', key).update(signed).digest();
  const received = Buffer.from(headers['webhook-signature'].replace('v1,', ''), 'base64');
  return received.length === expected.length && timingSafeEqual(received, expected);
}
```

Delivery is at-least-once, so dedupe on `webhook-id`. It is the same on every retry of an event. Respond with a 2xx within 10 seconds, otherwise the attempt counts as failed.

## Design notes

**Postgres as the queue.** I wanted the event and its deliveries to commit together, and I didn't want a second system to run for a service this size. `SKIP LOCKED` makes the table work fine as a queue. The trade-off is throughput: it polls, and it won't keep up with a real broker at high volume.

**At-least-once.** A worker can die after the receiver said 200 but before the result is saved, and then the webhook goes out again. There's no way around that over HTTP, so retries keep the same `webhook-id` and the receiver is expected to dedupe.

**Leases and fencing.** Claiming a row sets `locked_until` (send timeout + 30s) and bumps `attempt_count`. If the worker dies, the lease expires and the row is due again. Results are written with `WHERE attempt_count = <the one I claimed>`, so a worker that was just slow can't overwrite the state of whoever took over.

**SSRF.** Endpoint URLs are user input. Checking the hostname and then connecting leaves a gap where DNS can change between the two (rebinding), so the check runs inside the `lookup` function passed to `http.request`: the address that gets checked is the one the socket connects to. That's also why this uses `node:http` instead of `fetch`. Redirects are not followed.

**Idempotency keys are compared, not just matched.** Same key and same body returns the original event. Same key with a different body is rejected, since that is almost always a client bug.

**Raw SQL.** The claim query is the heart of this and I'd rather read it than guess what an ORM generates.

**Migrations on startup**, under an advisory lock so instances that boot together don't race.

## Configuration

See [.env.example](.env.example).

| Variable | Default | |
|---|---|---|
| `DATABASE_URL` | | required |
| `API_KEY` | | required |
| `PORT` | `3000` | |
| `WORKER_ENABLED` | `true` | `false` for an API-only instance |
| `POLL_INTERVAL_MS` | `1000` | how often an idle worker polls |
| `BATCH_SIZE` | `10` | deliveries claimed per poll |
| `MAX_ATTEMPTS` | `8` | |
| `RETRY_BASE_MS` | `15000` | wait after the first failure, x4 after each one, +/-20% |
| `RETRY_MAX_MS` | `21600000` | cap on the wait (6h) |
| `DELIVERY_TIMEOUT_MS` | `10000` | |
| `ALLOW_PRIVATE_TARGETS` | `false` | local development only |

## Tests

```bash
docker compose up -d db
npm test            # unit
npm run test:e2e    # real app, real Postgres, real HTTP receivers
```

The e2e suite uses its own database (`webhooks_test`). The cases I care most about are the concurrent ones: the same idempotency key arriving 8 times at once, a worker skipping rows another worker has locked, a delivery recovered after its lease expires, and a late result being ignored after a re-claim.

## Not done

- no ordering guarantee per endpoint
- no per-endpoint rate limiting
- endpoints that keep failing are not disabled automatically
- single API key, no tenants
- secrets are stored in plain text and can't be rotated
- nothing is ever purged
- no metrics endpoint

## License

MIT
