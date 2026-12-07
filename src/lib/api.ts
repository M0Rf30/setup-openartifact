// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Admin API client for the few calls the action needs: a session login, a
 * minted access token (the API does not mint tokens for tokens), and the
 * declarative apply. See scripts/dev-token.sh in the OpenArtifact repository.
 */

function cookieJar(res: Response, jar: Map<string, string>): void {
  for (const line of res.headers.getSetCookie()) {
    const [pair] = line.split(';');
    const i = pair?.indexOf('=') ?? -1;
    if (pair && i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
  }
}

const cookieHeader = (jar: Map<string, string>): string => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');

async function errorText(res: Response): Promise<string> {
  const text = await res.text();
  try {
    const obj = JSON.parse(text) as Record<string, unknown>;
    const code = obj['code'] ?? obj['error'] ?? obj['message'];
    if (typeof code === 'string') return code;
  } catch {
    // not JSON
  }
  return text.slice(0, 200);
}

/** Logs in as admin and mints an access token. */
export async function mintAdminToken(origin: string, password: string, name: string): Promise<string> {
  const jar = new Map<string, string>();
  const login = await fetch(`${origin}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password }),
  });
  if (!login.ok) throw new Error(`admin login failed: HTTP ${login.status} ${await errorText(login)}`);
  cookieJar(login, jar);
  const csrf = jar.get('oa_csrf');
  if (!csrf) throw new Error('admin login set no oa_csrf cookie');
  const res = await fetch(`${origin}/api/v1/auth/tokens`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(jar), 'X-CSRF-Token': csrf },
    body: JSON.stringify({ name, kind: 'access' }),
  });
  if (!res.ok) throw new Error(`token creation failed: HTTP ${res.status} ${await errorText(res)}`);
  const body = (await res.json()) as { token?: unknown };
  if (typeof body.token !== 'string') throw new Error('token response has no token');
  return body.token;
}

export interface ApplyItem {
  action: string;
  kind: string;
  name: string;
  result?: string;
  error?: string;
}

export interface ApplyResult {
  items: ApplyItem[];
}

/** POST /api/v1/admin/declarative/apply. Throws unless every change applied. */
export async function applyManifest(origin: string, token: string, manifest: string): Promise<ApplyResult> {
  const res = await fetch(`${origin}/api/v1/admin/declarative/apply`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ manifest }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`declarative apply failed: HTTP ${res.status} ${text.slice(0, 1000)}`);
  const body = JSON.parse(text) as ApplyResult;
  const bad = (body.items ?? []).filter((i) => i.result !== undefined && i.result !== 'applied' && i.result !== 'ok' && i.result !== 'unchanged');
  if (bad.length > 0) {
    throw new Error(`declarative apply: ${bad.map((i) => `${i.kind}/${i.name}: ${i.result} ${i.error ?? ''}`).join('; ')}`);
  }
  return body;
}

/** Reads the scrape endpoint of the (loopback-only) server. */
export async function scrapeMetrics(origin: string): Promise<string> {
  const res = await fetch(`${origin}/metrics`, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`GET /metrics: HTTP ${res.status}`);
  return res.text();
}
