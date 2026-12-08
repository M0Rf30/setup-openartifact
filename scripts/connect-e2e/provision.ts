// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

// Prepares a fresh OpenArtifact for the connect-mode e2e: waits for it, logs in
// as the bootstrap admin, applies manifest.yaml (repositories, service account,
// OIDC trust policy for this repository) and creates the release pipeline,
// which the declarative API has no kind for. Writes `admin-token` (masked) to
// GITHUB_OUTPUT for the static-token jobs.
//
// Environment: OA_URL, ADMIN_PASSWORD, REPOSITORY (owner/name), AUDIENCE, and
// optionally MAVEN_UPSTREAM (the upstream of the maven-central proxy, Maven
// Central by default).
// Run with node 24: node scripts/connect-e2e/provision.ts

import { appendFileSync, readFileSync } from 'node:fs';
import { applyManifest, mintAdminToken } from '../../src/lib/api.ts';

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is required`);
  return v;
}

const origin = need('OA_URL').replace(/\/+$/, '');
const password = need('ADMIN_PASSWORD');
const repository = need('REPOSITORY');
const audience = need('AUDIENCE');

async function waitReady(): Promise<void> {
  const deadline = Date.now() + 180_000;
  for (;;) {
    try {
      const res = await fetch(`${origin}/readyz`, { signal: AbortSignal.timeout(5000) });
      if (res.ok) return;
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) throw new Error(`${origin} was not ready after 180s`);
    await new Promise((r) => setTimeout(r, 2000));
  }
}

async function api(token: string, method: string, path: string, body?: unknown): Promise<unknown> {
  const res = await fetch(`${origin}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : undefined;
}

await waitReady();
const token = await mintAdminToken(origin, password, 'e2e-admin');
console.log(`::add-mask::${token}`);

const manifest = readFileSync(new URL('./manifest.yaml', import.meta.url), 'utf8')
  .replaceAll('${REPOSITORY}', repository)
  .replaceAll('${AUDIENCE}', audience)
  .replaceAll('${MAVEN_UPSTREAM}', process.env['MAVEN_UPSTREAM'] || 'https://repo.maven.apache.org/maven2');
const applied = await applyManifest(origin, token, manifest);
console.log(applied.items.map((i) => `${i.action} ${i.kind}/${i.name}: ${i.result ?? ''}`).join('\n'));

const repoId = async (name: string): Promise<string> => {
  const doc = (await api(token, 'GET', `/api/v1/repository/${encodeURIComponent(name)}`)) as { id: string };
  return doc.id;
};
await api(token, 'POST', '/api/v1/pipelines', {
  name: 'e2e',
  description: 'raw-dev to raw-prod',
  stages: [
    { name: 'dev', repo_id: await repoId('raw-dev') },
    { name: 'prod', repo_id: await repoId('raw-prod') },
  ],
});
console.log('created pipeline e2e (dev -> prod)');

if (process.env['GITHUB_OUTPUT']) appendFileSync(process.env['GITHUB_OUTPUT'], `admin-token=${token}\n`);
