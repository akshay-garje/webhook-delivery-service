import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import {
  hostOf,
  isPrivateAddress,
  PrivateAddressError,
  publicLookup,
} from './address-guard.js';

export interface SendResult {
  ok: boolean;
  statusCode?: number;
  error?: string;
  durationMs: number;
}

export interface SendOptions {
  timeoutMs: number;
  allowPrivateTargets: boolean;
}

// Never rejects. Only 2xx is a success; redirects are not followed since
// the target of a redirect would bypass the address guard.
export function send(
  url: string,
  headers: Record<string, string>,
  body: string,
  options: SendOptions,
): Promise<SendResult> {
  const started = performance.now();
  const finish = (result: Omit<SendResult, 'durationMs'>): SendResult => ({
    ...result,
    durationMs: Math.round(performance.now() - started),
  });

  return new Promise((resolve) => {
    const target = new URL(url);
    const host = hostOf(url);
    // IP literals never reach the lookup hook
    if (!options.allowPrivateTargets && isIP(host) && isPrivateAddress(host)) {
      resolve(
        finish({ ok: false, error: new PrivateAddressError(host).message }),
      );
      return;
    }

    const timeout = AbortSignal.timeout(options.timeoutMs);
    const transport = target.protocol === 'https:' ? https : http;
    const request = transport.request(
      target,
      {
        method: 'POST',
        headers: { ...headers, 'content-length': Buffer.byteLength(body) },
        lookup: options.allowPrivateTargets ? undefined : publicLookup,
        signal: timeout,
      },
      (response) => {
        response.on('error', () => undefined);
        response.resume();
        const statusCode = response.statusCode ?? 0;
        const ok = statusCode >= 200 && statusCode < 300;
        resolve(
          finish(
            ok
              ? { ok, statusCode }
              : { ok, statusCode, error: `HTTP ${statusCode}` },
          ),
        );
      },
    );
    request.on('error', (error) => {
      const message = timeout.aborted
        ? `No response within ${options.timeoutMs} ms`
        : error.message || error.name;
      resolve(finish({ ok: false, error: message }));
    });
    request.end(body);
  });
}
