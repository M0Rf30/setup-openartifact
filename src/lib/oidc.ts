// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { sleep as defaultSleep } from './exec.ts';

export interface Exchange {
  accessToken: string;
  expiresIn?: number;
  expiresAt?: string;
}

/** The server refused the exchange (HTTP 4xx) or kept failing (HTTP 5xx, network). */
export class ExchangeError extends Error {
  readonly status: number | undefined;
  constructor(message: string, status?: number) {
    super(message);
    this.name = 'ExchangeError';
    this.status = status;
  }
}

export interface ExchangeOptions {
  /** Server origin without a trailing slash. */
  server: string;
  /** The ID token the CI system signed for the audience of the trust policy. */
  idToken: string;
  /** Trust policy by name; empty lets the server pick the one that accepts the token. */
  policy?: string;
  attempts?: number;
  /** Injected for tests. */
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
}

/** Seconds of a Retry-After header (the server sends whole seconds), capped. */
export function retryAfterMs(header: string | null, fallbackMs: number): number {
  const sec = header !== null && /^\d+$/.test(header.trim()) ? Number(header) : NaN;
  return Number.isFinite(sec) ? Math.min(sec, 30) * 1000 : fallbackMs;
}

/**
 * POST /api/v1/auth/oidc/exchange. The endpoint answers every refusal of the
 * token with the same 401, so it is never retried; 429, 5xx and network errors
 * are, with backoff.
 */
export async function exchangeIdToken(opts: ExchangeOptions): Promise<Exchange> {
  const doFetch = opts.fetchFn ?? fetch;
  const sleep = opts.sleepFn ?? defaultSleep;
  const attempts = opts.attempts ?? 4;
  const body = JSON.stringify(opts.policy ? { token: opts.idToken, policy: opts.policy } : { token: opts.idToken });
  let last: ExchangeError | undefined;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    let res: Response;
    try {
      res = await doFetch(`${opts.server}/api/v1/auth/oidc/exchange`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body,
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      last = new ExchangeError(`token exchange: cannot reach ${opts.server}: ${err instanceof Error ? err.message : String(err)}`);
      if (attempt < attempts) await sleep(1000 * attempt);
      continue;
    }

    if (res.status === 401) {
      throw new ExchangeError(
        'token exchange refused (HTTP 401): the ID token is invalid or expired, was issued for another audience, ' +
          'no enabled trust policy matches its claims, or the service account is disabled. ' +
          'Check the audience input against the policy and the policy conditions (the server log carries the reason).',
        401,
      );
    }
    if (res.status === 429 || res.status >= 500) {
      last = new ExchangeError(`token exchange: HTTP ${res.status}`, res.status);
      if (attempt < attempts) await sleep(retryAfterMs(res.headers.get('retry-after'), 1000 * attempt));
      continue;
    }
    if (!res.ok) {
      throw new ExchangeError(`token exchange failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`, res.status);
    }

    const doc = (await res.json()) as { access_token?: unknown; expires_in?: unknown; expires_at?: unknown };
    if (typeof doc.access_token !== 'string' || doc.access_token === '') {
      throw new ExchangeError('token exchange: the server answered without an access token', res.status);
    }
    return {
      accessToken: doc.access_token,
      ...(typeof doc.expires_in === 'number' ? { expiresIn: doc.expires_in } : {}),
      ...(typeof doc.expires_at === 'string' ? { expiresAt: doc.expires_at } : {}),
    };
  }
  throw last ?? new ExchangeError('token exchange failed');
}
