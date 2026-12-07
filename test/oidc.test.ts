// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { getRepository, isLoopback, normalizeServerUrl } from '../src/lib/oaapi.ts';
import { ExchangeError, exchangeIdToken, retryAfterMs } from '../src/lib/oidc.ts';

type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void;

async function withServer<T>(handler: Handler, fn: (origin: string) => Promise<T>): Promise<T> {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => handler(req, res, body));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    return await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.close();
  }
}

const json = (res: ServerResponse, status: number, doc: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(doc));
};

test('exchange posts the ID token (and policy) and returns the access token', async () => {
  let seen = { method: '', url: '', body: '' };
  const ok: Handler = (req, res, body) => {
    seen = { method: req.method ?? '', url: req.url ?? '', body };
    json(res, 200, { access_token: 'oa_dep_x', token_type: 'Bearer', expires_in: 900, expires_at: '2030-01-01T00:00:00Z' });
  };
  const result = await withServer(ok, (server) => exchangeIdToken({ server, idToken: 'jwt', policy: 'ci' }));
  assert.deepEqual(result, { accessToken: 'oa_dep_x', expiresIn: 900, expiresAt: '2030-01-01T00:00:00Z' });
  assert.equal(seen.method, 'POST');
  assert.equal(seen.url, '/api/v1/auth/oidc/exchange');
  assert.deepEqual(JSON.parse(seen.body), { token: 'jwt', policy: 'ci' });
});

test('a refused token is not retried and explains the usual causes', async () => {
  let calls = 0;
  const refuse: Handler = (_req, res) => {
    calls++;
    json(res, 401, { error: 'invalid_token' });
  };
  await withServer(refuse, async (server) => {
    await assert.rejects(
      exchangeIdToken({ server, idToken: 'jwt', sleepFn: async () => {} }),
      (err: unknown) => err instanceof ExchangeError && err.status === 401 && /audience/.test(err.message),
    );
  });
  assert.equal(calls, 1);
});

test('rate limits and server errors are retried, honouring Retry-After', async () => {
  let calls = 0;
  const sleeps: number[] = [];
  const flaky: Handler = (_req, res) => {
    calls++;
    if (calls === 1) json(res, 429, { error: 'rate' }, { 'Retry-After': '2' });
    else if (calls === 2) json(res, 503, {});
    else json(res, 200, { access_token: 'oa_dep_y' });
  };
  const result = await withServer(flaky, (server) =>
    exchangeIdToken({ server, idToken: 'jwt', sleepFn: async (ms) => void sleeps.push(ms) }),
  );
  assert.equal(result.accessToken, 'oa_dep_y');
  assert.equal(calls, 3);
  assert.equal(sleeps[0], 2000);
});

test('an unreachable server fails after the attempts', async () => {
  await assert.rejects(
    exchangeIdToken({ server: 'http://127.0.0.1:1', idToken: 'jwt', attempts: 2, sleepFn: async () => {} }),
    /cannot reach/,
  );
});

test('Retry-After is whole seconds, capped', () => {
  assert.equal(retryAfterMs('3', 100), 3000);
  assert.equal(retryAfterMs('9999', 100), 30_000);
  assert.equal(retryAfterMs(null, 100), 100);
  assert.equal(retryAfterMs('Wed, 21 Oct 2026 07:28:00 GMT', 100), 100);
});

test('server-url is normalised and refuses credentials', () => {
  assert.equal(normalizeServerUrl(' https://oa.example.com/ '), 'https://oa.example.com');
  assert.equal(normalizeServerUrl('https://example.com/oa//'), 'https://example.com/oa');
  assert.equal(normalizeServerUrl('http://127.0.0.1:8080'), 'http://127.0.0.1:8080');
  assert.throws(() => normalizeServerUrl('https://u:p@oa.example.com'), /credentials/);
  assert.throws(() => normalizeServerUrl('ftp://oa.example.com'), /http or https/);
  assert.throws(() => normalizeServerUrl('oa.example.com'), /not a URL/);
  assert.ok(isLoopback('http://127.0.0.1:8080'));
  assert.ok(isLoopback('http://localhost:8080'));
  assert.ok(!isLoopback('http://oa.example.com'));
});

test('getRepository reads format and type and reports access problems', async () => {
  const handler: Handler = (req, res) => {
    if (req.headers.authorization !== 'Bearer tok') return json(res, 401, {});
    if (req.url === '/api/v1/repository/npm-hosted') return json(res, 200, { name: 'npm-hosted', format: 'npm', repo_type: 'hosted' });
    if (req.url === '/api/v1/repository/a%2Fb') return json(res, 200, { name: 'a/b', format: 'docker' });
    json(res, 404, { message: 'repository not found' });
  };
  await withServer(handler, async (origin) => {
    assert.deepEqual(await getRepository(origin, 'tok', 'npm-hosted'), { name: 'npm-hosted', format: 'npm', repoType: 'hosted' });
    assert.equal((await getRepository(origin, 'tok', 'a/b')).repoType, 'hosted');
    await assert.rejects(getRepository(origin, 'tok', 'nope'), /not found or not readable.*repository not found/);
    await assert.rejects(getRepository(origin, 'bad', 'npm-hosted'), /did not accept the token/);
  });
});
