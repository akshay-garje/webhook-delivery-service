// Usage: docker compose up --build -d && npm run demo
// Runs a receiver that fails twice, then accepts, and prints the attempts.
import { createHmac, timingSafeEqual } from 'node:crypto';
import http from 'node:http';

const API_URL = process.env.API_URL ?? 'http://localhost:3000';
const API_KEY = process.env.API_KEY ?? 'dev-key';
const RECEIVER_PORT = Number(process.env.RECEIVER_PORT ?? 4000);
// the service is inside Docker, this script is on the host
const RECEIVER_URL =
  process.env.RECEIVER_URL ??
  `http://host.docker.internal:${RECEIVER_PORT}/hook`;

function isGenuine(secret, headers, body) {
  const key = Buffer.from(secret.replace('whsec_', ''), 'base64');
  const signed = `${headers['webhook-id']}.${headers['webhook-timestamp']}.${body}`;
  const expected = createHmac('sha256', key).update(signed).digest();
  const received = Buffer.from(
    String(headers['webhook-signature']).replace('v1,', ''),
    'base64',
  );
  return (
    received.length === expected.length && timingSafeEqual(received, expected)
  );
}

async function api(method, path, body, headers = {}) {
  const response = await fetch(API_URL + path, {
    method,
    headers: {
      authorization: `Bearer ${API_KEY}`,
      'content-type': 'application/json',
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

let secret;
let requests = 0;
const receiver = http.createServer((request, response) => {
  let body = '';
  request.on('data', (chunk) => (body += chunk));
  request.on('end', () => {
    requests += 1;
    const genuine = isGenuine(secret, request.headers, body);
    const status = !genuine ? 401 : requests < 3 ? 503 : 200;
    console.log(
      `  receiver: request ${requests}, signature ${genuine ? 'valid' : 'INVALID'}, answering ${status}`,
    );
    response.writeHead(status).end();
  });
});
await new Promise((resolve) => receiver.listen(RECEIVER_PORT, resolve));

const endpoint = await api('POST', '/endpoints', {
  url: RECEIVER_URL,
  description: 'Demo receiver',
  eventTypes: ['order.paid'],
});
secret = endpoint.secret;
console.log(`Registered endpoint ${RECEIVER_URL}`);

try {
  const event = await api(
    'POST',
    '/events',
    { type: 'order.paid', payload: { orderId: 42, amount: 1999 } },
    { 'idempotency-key': `demo-${Date.now()}` },
  );
  console.log(
    `Sent event ${event.id}, queued for ${event.deliveries} endpoint. Waiting for delivery:`,
  );

  let delivery;
  do {
    await new Promise((resolve) => setTimeout(resolve, 500));
    const [queued] = (await api('GET', `/events/${event.id}`)).deliveries;
    delivery = await api('GET', `/deliveries/${queued.id}`);
  } while (delivery.status === 'pending');

  console.log(
    `\nDelivery ${delivery.status} after ${delivery.attempts.length} attempts:`,
  );
  console.table(
    delivery.attempts.map((attempt) => ({
      attempt: attempt.attempt,
      at: attempt.createdAt.slice(11, 23),
      result: attempt.error ?? `HTTP ${attempt.statusCode}`,
      ms: attempt.durationMs,
    })),
  );
} finally {
  await api('DELETE', `/endpoints/${endpoint.id}`);
  receiver.close();
}
