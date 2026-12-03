import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { AppModule } from '../src/app.module.js';
import { type AppConfig, CONFIG } from '../src/config.js';

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ??
  'postgres://postgres:postgres@localhost:5433/webhooks_test';

// worker loop is off; tests call worker.runOnce() themselves
export const testConfig: AppConfig = {
  port: 0,
  databaseUrl: TEST_DATABASE_URL,
  apiKey: 'test-key',
  workerEnabled: false,
  pollIntervalMs: 1000,
  batchSize: 10,
  maxAttempts: 3,
  retryBaseMs: 1,
  retryMaxMs: 50,
  deliveryTimeoutMs: 1000,
  allowPrivateTargets: true,
};

export async function startApp(
  overrides: Partial<AppConfig> = {},
): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(CONFIG)
    .useValue({ ...testConfig, ...overrides })
    .compile();
  const app = moduleRef.createNestApplication();
  await app.init();
  return app;
}

export interface ReceivedRequest {
  headers: http.IncomingHttpHeaders;
  body: string;
}

export interface Receiver {
  url: string;
  port: number;
  requests: ReceivedRequest[];
  close(): Promise<void>;
}

// respond(n) gets the 1-based request number; 'hang' never answers
export async function startReceiver(
  respond: (
    requestNumber: number,
  ) => number | 'hang' | Promise<number | 'hang'> = () => 200,
): Promise<Receiver> {
  const requests: ReceivedRequest[] = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', async () => {
      requests.push({ headers: request.headers, body });
      const status = await respond(requests.length);
      if (status !== 'hang') response.writeHead(status).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/hook`,
    port,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export const sleep = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));
