// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clientEnv, clientUrls, mavenSettings } from '../src/lib/clients.ts';
import { DEFAULT_REPOSITORIES } from '../src/lib/defaults.ts';
import { parseRepositories, pickRepos } from '../src/lib/manifest.ts';

test('default manifest declares one public proxy per client format', () => {
  const refs = parseRepositories(DEFAULT_REPOSITORIES);
  assert.deepEqual(refs.map((r) => r.format).sort(), ['docker', 'go', 'maven', 'npm', 'pypi']);
  assert.ok(refs.every((r) => r.repoType === 'proxy' && r.isPublic));
});

test('client URLs follow the server URL shapes of internal/clientsetup', () => {
  const urls = clientUrls('http://127.0.0.1:8080/', pickRepos(parseRepositories(DEFAULT_REPOSITORIES)));
  assert.equal(urls.npm, 'http://127.0.0.1:8080/repos/npm-proxy/');
  assert.equal(urls.pypi, 'http://127.0.0.1:8080/repos/pypi-proxy/simple/');
  assert.equal(urls.go, 'http://127.0.0.1:8080/repos/go-proxy');
  assert.equal(urls.maven, 'http://127.0.0.1:8080/repos/maven/maven-central/');
  assert.equal(urls.dockerRegistry, '127.0.0.1:8080');
  assert.equal(urls.dockerPrefix, '127.0.0.1:8080/dockerhub');
});

test('a custom manifest picks proxies and groups, not hosted repositories', () => {
  const manifest = `
apiVersion: openartifact.io/v1
kind: Repository
metadata: {name: npm-hosted}
spec: {format: npm, repo_type: hosted}
---
apiVersion: openartifact.io/v1
kind: Repository
metadata: {name: npm-mirror}
spec: {format: npm, repo_type: proxy, public: true}
---
apiVersion: openartifact.io/v1
kind: ServiceAccount
metadata: {name: ci}
spec: {}
`;
  const picked = pickRepos(parseRepositories(manifest));
  assert.equal(picked.npm?.name, 'npm-mirror');
  assert.equal(picked.pypi, undefined);
});

test('an override must name a repository of the format', () => {
  const refs = parseRepositories(DEFAULT_REPOSITORIES);
  assert.equal(pickRepos(refs, { npm: 'npm-proxy' }).npm?.name, 'npm-proxy');
  assert.throws(() => pickRepos(refs, { npm: 'pypi-proxy' }), /not a npm repository/);
});

test('manifests without a Repository or with bad YAML are rejected up front', () => {
  assert.throws(() => parseRepositories('kind: User\nmetadata: {name: x}\n'), /no Repository/);
  assert.throws(() => parseRepositories('a: [unclosed'), /invalid YAML/);
  assert.throws(() => parseRepositories('kind: Repository\nmetadata: {name: x}\nspec: {}\n'), /no spec.format/);
});

test('client environment and maven settings', () => {
  const urls = clientUrls('http://127.0.0.1:9000', pickRepos(parseRepositories(DEFAULT_REPOSITORIES)));
  const env = clientEnv(urls);
  assert.equal(env['NPM_CONFIG_REGISTRY'], 'http://127.0.0.1:9000/repos/npm-proxy/');
  assert.equal(env['PIP_INDEX_URL'], 'http://127.0.0.1:9000/repos/pypi-proxy/simple/');
  assert.equal(env['GOPROXY'], 'http://127.0.0.1:9000/repos/go-proxy');
  const xml = mavenSettings('http://127.0.0.1:9000/repos/maven/a&b/');
  assert.match(xml, /<mirrorOf>\*<\/mirrorOf>/);
  assert.match(xml, /a&amp;b/);
});
