// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

/** The part of a repository the client setup needs. */
export interface RepoInfo {
  name: string;
  format: string;
  /** hosted, proxy or group. */
  repoType: string;
}

/**
 * Normalises the server-url input: http(s) origin plus an optional path prefix,
 * no trailing slash, no credentials, query or fragment.
 */
export function normalizeServerUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new Error(`input server-url: "${input}" is not a URL`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error(`input server-url: expected http or https, got ${url.protocol}`);
  if (url.username || url.password) throw new Error('input server-url must not carry credentials');
  if (url.search || url.hash) throw new Error('input server-url must not carry a query or fragment');
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/** True for a loopback host: the only place plain http is unremarkable. */
export function isLoopback(serverUrl: string): boolean {
  const host = new URL(serverUrl).hostname;
  return host === 'localhost' || host === '[::1]' || /^127\./.test(host);
}

async function errorText(res: Response): Promise<string> {
  const text = await res.text();
  try {
    const obj = JSON.parse(text) as Record<string, unknown>;
    for (const key of ['message', 'error', 'code']) {
      const v = obj[key];
      if (typeof v === 'string' && v) return v;
    }
  } catch {
    // not JSON
  }
  return text.slice(0, 200);
}

/** GET /api/v1/repository/{name}: format and type, which decide the client URLs. */
export async function getRepository(server: string, token: string, name: string): Promise<RepoInfo> {
  const res = await fetch(`${server}/api/v1/repository/${encodeURIComponent(name)}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(30_000),
  });
  if (res.status === 401) throw new Error(`repository ${name}: the server did not accept the token (HTTP 401)`);
  if (res.status === 403 || res.status === 404) {
    throw new Error(`repository ${name}: not found or not readable by this token (HTTP ${res.status} ${await errorText(res)})`);
  }
  if (!res.ok) throw new Error(`repository ${name}: HTTP ${res.status} ${await errorText(res)}`);
  const doc = (await res.json()) as { name?: unknown; format?: unknown; repo_type?: unknown };
  if (typeof doc.format !== 'string') throw new Error(`repository ${name}: the server answered without a format`);
  return {
    name: typeof doc.name === 'string' ? doc.name : name,
    format: doc.format,
    repoType: typeof doc.repo_type === 'string' && doc.repo_type ? doc.repo_type : 'hosted',
  };
}
