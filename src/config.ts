export interface AppConfig {
  port: number;
  databaseUrl: string;
  apiKey: string;
  workerEnabled: boolean;
  pollIntervalMs: number;
  batchSize: number;
  maxAttempts: number;
  retryBaseMs: number;
  retryMaxMs: number;
  deliveryTimeoutMs: number;
  allowPrivateTargets: boolean; // dev only
}

export const CONFIG = Symbol('CONFIG');

type Env = Record<string, string | undefined>;

function required(env: Env, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function positiveInt(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer, got "${raw}"`);
  }
  return value;
}

export function loadConfig(env: Env = process.env): AppConfig {
  return {
    port: positiveInt(env, 'PORT', 3000),
    databaseUrl: required(env, 'DATABASE_URL'),
    apiKey: required(env, 'API_KEY'),
    workerEnabled: env.WORKER_ENABLED !== 'false',
    pollIntervalMs: positiveInt(env, 'POLL_INTERVAL_MS', 1000),
    batchSize: positiveInt(env, 'BATCH_SIZE', 10),
    maxAttempts: positiveInt(env, 'MAX_ATTEMPTS', 8),
    retryBaseMs: positiveInt(env, 'RETRY_BASE_MS', 15_000),
    retryMaxMs: positiveInt(env, 'RETRY_MAX_MS', 6 * 60 * 60 * 1000),
    deliveryTimeoutMs: positiveInt(env, 'DELIVERY_TIMEOUT_MS', 10_000),
    allowPrivateTargets: env.ALLOW_PRIVATE_TARGETS === 'true',
  };
}
