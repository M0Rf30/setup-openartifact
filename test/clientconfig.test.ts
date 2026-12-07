// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseClients, planClient, repoBaseUrl, type ClientContext, type ClientName } from '../src/lib/clientconfig.ts';
import type { RepoInfo } from '../src/lib/oaapi.ts';

const ctx = (env: Record<string, string> = {}): ClientContext => ({
  origin: 'https://oa.example.com',
  username: 'openartifact',
  token: 'oa_dep_secret',
  dir: '/tmp/oa',
  home: '/home/runner',
  env,
});

const repo = (name: string, format: string, repoType = 'hosted'): RepoInfo => ({ name, format, repoType });
const plan = (client: ClientName, r: RepoInfo, env: Record<string, string> = {}) => planClient(ctx(env), { client, repository: r.name }, r);

test('URL shapes follow internal/clientsetup: isolated formats under /repos/<format>/, docker at the root', () => {
  assert.equal(repoBaseUrl('npm', 'https://oa.example.com', 'npm-all'), 'https://oa.example.com/repos/npm-all');
  assert.equal(repoBaseUrl('maven', 'https://oa.example.com', 'central'), 'https://oa.example.com/repos/maven/central');
  assert.equal(repoBaseUrl('docker', 'https://oa.example.com', 'dock'), 'https://oa.example.com');
  assert.equal(repoBaseUrl('npm', 'https://oa.example.com/oa', 'a b'), 'https://oa.example.com/oa/repos/a%20b');
});

test('clients accept lists, client=repository entries, aliases and a repository map', () => {
  assert.deepEqual(parseClients('npm, pip', 'all'), [
    { client: 'npm', repository: 'all' },
    { client: 'pip', repository: 'all' },
  ]);
  assert.deepEqual(parseClients('npm=a\ndocker=b', ''), [
    { client: 'npm', repository: 'a' },
    { client: 'docker', repository: 'b' },
  ]);
  assert.deepEqual(parseClients('uv mvn', 'pip=pypi-all\nmaven=central'), [
    { client: 'pip', repository: 'pypi-all' },
    { client: 'maven', repository: 'central' },
  ]);
  assert.deepEqual(parseClients('', ''), []);
});

test('clients without a repository, unknown clients and stray map entries are rejected', () => {
  assert.throws(() => parseClients('npm', ''), /npm needs a repository/);
  assert.throws(() => parseClients('rubygems', 'x'), /unknown client "rubygems"/);
  assert.throws(() => parseClients('npm', 'x=y'), /unknown client "x"/);
  assert.throws(() => parseClients('npm=a', 'pip=y'), /pip is not listed/);
  assert.throws(() => parseClients('npm=a npm=b', ''), /two repositories/);
  assert.throws(() => parseClients('npm', 'a b'), /several repositories/);
});

test('a client refuses a repository of another format', () => {
  assert.throws(() => plan('npm', repo('pypi-all', 'pypi')), /npm needs a npm repository, but pypi-all is pypi/);
  assert.throws(() => plan('docker', repo('x', 'npm')), /needs a docker repository/);
});

test('npm reads the token from OA_TOKEN: no secret lands in the file', () => {
  const p = plan('npm', repo('npm-all', 'npm', 'group'));
  const file = p.files[0];
  assert.ok(file);
  assert.equal(file.mode, 0o600);
  assert.equal(
    file.content,
    '# Written by setup-openartifact\nregistry=https://oa.example.com/repos/npm-all/\n//oa.example.com/repos/npm-all/:_authToken=${OA_TOKEN}\n',
  );
  assert.ok(!file.content.includes('oa_dep_secret'));
  assert.equal(p.env['NPM_CONFIG_USERCONFIG'], file.path);
  assert.equal(p.env['YARN_NPM_REGISTRY_SERVER'], 'https://oa.example.com/repos/npm-all/');
  assert.equal(p.outputs['npm-registry'], 'https://oa.example.com/repos/npm-all/');
});

test('pip and uv get an index with credentials, twine the upload URL', () => {
  const p = plan('pip', repo('pypi-all', 'pypi', 'group'));
  assert.equal(p.env['PIP_INDEX_URL'], 'https://openartifact:oa_dep_secret@oa.example.com/repos/pypi-all/simple/');
  assert.equal(p.env['UV_DEFAULT_INDEX'], p.env['PIP_INDEX_URL']);
  assert.equal(p.outputs['pypi-index'], 'https://oa.example.com/repos/pypi-all/simple/');
  const t = plan('twine', repo('pypi-all', 'pypi'));
  assert.deepEqual(t.env, {
    TWINE_REPOSITORY_URL: 'https://oa.example.com/repos/pypi-all/legacy/',
    TWINE_USERNAME: 'openartifact',
    TWINE_PASSWORD: 'oa_dep_secret',
  });
});

test('maven: a proxy mirrors everything, a hosted repository only gets credentials; MAVEN_ARGS is appended to', () => {
  const proxy = plan('maven', repo('central', 'maven', 'proxy'), { MAVEN_ARGS: '-B' });
  const settings = proxy.files[0];
  assert.ok(settings);
  assert.match(settings.content, /<mirrorOf>\*<\/mirrorOf>/);
  assert.match(settings.content, /<url>https:\/\/oa\.example\.com\/repos\/maven\/central\/<\/url>/);
  assert.match(settings.content, /<password>\$\{env\.OA_TOKEN\}<\/password>/);
  assert.ok(!settings.content.includes('oa_dep_secret'));
  assert.equal(proxy.env['MAVEN_ARGS'], `-B -s ${settings.path}`);

  const hosted = plan('maven', repo('releases', 'maven', 'hosted'));
  assert.ok(!hosted.files[0]?.content.includes('<mirror>'));
  assert.match(hosted.files[0]?.content ?? '', /<id>releases<\/id>/);
  assert.equal(hosted.warnings.length, 1);
});

test('gradle: a proxy replaces the repositories, a hosted repository is added and published to', () => {
  const proxy = plan('gradle', repo('central', 'maven', 'proxy'), { GRADLE_USER_HOME: '/opt/gh' });
  const script = proxy.files[0];
  assert.equal(script?.path, '/opt/gh/init.d/setup-openartifact.init.gradle');
  assert.match(script?.content ?? '', /def oaReplace = true/);
  assert.match(script?.content ?? '', /def oaUrl = 'https:\/\/oa\.example\.com\/repos\/maven\/central\/'/);
  assert.match(script?.content ?? '', /System\.getenv\('OA_TOKEN'\)/);
  assert.ok(!script?.content.includes('oa_dep_secret'));
  const hosted = plan('gradle', repo('releases', 'maven', 'hosted'));
  assert.match(hosted.files[0]?.content ?? '', /def oaReplace = false/);
  assert.equal(hosted.files[0]?.path, '/home/runner/.gradle/init.d/setup-openartifact.init.gradle');
});

test('go: plain http gets no credentials, since cmd/go refuses to send them', () => {
  const c = { ...ctx(), origin: 'http://localhost:8080' };
  const p = planClient(c, { client: 'go', repository: 'goproxy' }, repo('goproxy', 'go', 'proxy'));
  assert.equal(p.env['GOPROXY'], 'http://localhost:8080/repos/goproxy');
  assert.equal(p.warnings.length, 1);
});

test('go: hosted keeps direct and skips the checksum database, a proxy does not fall back', () => {
  const hosted = plan('go', repo('gomods', 'go', 'hosted'));
  assert.equal(hosted.env['GOPROXY'], 'https://openartifact:oa_dep_secret@oa.example.com/repos/gomods,direct');
  assert.equal(hosted.env['GONOSUMDB'], '*');
  const proxy = plan('go', repo('goproxy', 'go', 'proxy'));
  assert.equal(proxy.env['GOPROXY'], 'https://openartifact:oa_dep_secret@oa.example.com/repos/goproxy');
  assert.equal(proxy.env['GONOSUMDB'], undefined);
});

test('docker and helm log in with the token on stdin and log out afterwards', () => {
  const d = plan('docker', repo('dock', 'docker'));
  assert.deepEqual(d.commands, [{ cmd: 'docker', args: ['login', 'oa.example.com', '-u', 'openartifact', '--password-stdin'], input: 'oa_dep_secret' }]);
  assert.deepEqual(d.undo, [{ cmd: 'docker', args: ['logout', 'oa.example.com'] }]);
  assert.equal(d.outputs['docker-prefix'], 'oa.example.com/dock');

  const h = plan('helm', repo('charts', 'helm'));
  assert.deepEqual(h.commands[0]?.args, ['repo', 'add', 'charts', 'https://oa.example.com/repos/charts', '--username', 'openartifact', '--password-stdin', '--force-update']);
  assert.equal(h.commands[0]?.input, 'oa_dep_secret');
  assert.ok(!h.commands[0]?.args.includes('oa_dep_secret'));
  assert.deepEqual(h.undo, [{ cmd: 'helm', args: ['repo', 'remove', 'charts'] }]);
});

test('cargo registers a named registry through the environment; the name is made valid', () => {
  const p = plan('cargo', repo('crates.hosted-1', 'cargo', 'hosted'));
  assert.equal(p.env['CARGO_REGISTRIES_CRATES_HOSTED_1_INDEX'], 'sparse+https://oa.example.com/repos/crates.hosted-1/index/');
  assert.equal(p.env['CARGO_REGISTRIES_CRATES_HOSTED_1_TOKEN'], 'Bearer oa_dep_secret');
  assert.equal(p.env['CARGO_REGISTRIES_CRATES_HOSTED_1_CREDENTIAL_PROVIDER'], 'cargo:token');
  assert.equal(p.outputs['cargo-registry'], 'crates_hosted-1');
  assert.equal(p.warnings.length, 0);
  assert.equal(plan('cargo', repo('c', 'cargo', 'proxy')).warnings.length, 1);
});

test('nuget adds a source and passes the credential through the environment', () => {
  const p = plan('nuget', repo('nuget-all', 'nuget', 'group'));
  assert.deepEqual(p.commands, [{ cmd: 'dotnet', args: ['nuget', 'add', 'source', 'https://oa.example.com/repos/nuget-all/v3/index.json', '--name', 'openartifact'] }]);
  assert.equal(p.env['NuGetPackageSourceCredentials_openartifact'], 'Username=openartifact;Password=oa_dep_secret;ValidAuthenticationTypes=basic');
  assert.deepEqual(p.undo, [{ cmd: 'dotnet', args: ['nuget', 'remove', 'source', 'openartifact'] }]);
  const http = planClient({ ...ctx(), origin: 'http://127.0.0.1:8080' }, { client: 'nuget', repository: 'n' }, repo('n', 'nuget'));
  assert.ok(http.commands[0]?.args.includes('--allow-insecure-connections'));
});
