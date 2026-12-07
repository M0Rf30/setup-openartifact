// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseConnectInputs } from '../src/lib/connectinputs.ts';

const env = {
  GITHUB_REPOSITORY: 'acme/widgets',
  GITHUB_RUN_NUMBER: '42',
  GITHUB_RUN_ID: '9001',
  GITHUB_SHA: 'abc123',
  GITHUB_SERVER_URL: 'https://github.com',
};

const parse = (inputs: Record<string, string>, e: Record<string, string> = env) =>
  parseConnectInputs((n) => inputs[n] ?? '', e);

test('defaults: latest oa, auto auth, audience is the server URL, build metadata from the run', () => {
  const i = parse({ 'server-url': 'https://oa.example.com/' });
  assert.equal(i.serverUrl, 'https://oa.example.com');
  assert.equal(i.oaVersion, 'latest');
  assert.equal(i.authMethod, 'auto');
  assert.equal(i.audience, 'https://oa.example.com');
  assert.deepEqual(i.build, { name: 'acme/widgets', number: '42', url: 'https://github.com/acme/widgets/actions/runs/9001', revision: 'abc123' });
  assert.equal(i.upload, undefined);
  assert.equal(i.bundle, undefined);
  assert.equal(i.promote, undefined);
  assert.equal(i.check, undefined);
});

test('oa-version, auth-method and token are validated', () => {
  assert.equal(parse({ 'server-url': 'https://x', 'oa-version': 'v0.27.0' }).oaVersion, '0.27.0');
  assert.throws(() => parse({ 'server-url': 'https://x', 'oa-version': 'main' }), /oa-version/);
  assert.throws(() => parse({ 'server-url': 'https://x', 'auth-method': 'password' }), /auth-method/);
  assert.throws(() => parse({ 'server-url': 'https://x', 'auth-method': 'token' }), /token is required/);
});

test('upload needs a repository and files; properties are one key=value per line', () => {
  const base = { 'server-url': 'https://x', upload: 'true' };
  assert.throws(() => parse(base), /upload-repository is required/);
  assert.throws(() => parse({ ...base, 'upload-repository': 'raw' }), /upload-files is required/);
  const i = parse({
    ...base,
    'upload-repository': 'raw',
    'upload-files': 'dist/*.tgz\nout/app.zip',
    'upload-flat': 'true',
    'upload-properties': 'team=core\nnote=a,b',
  });
  assert.deepEqual(i.upload, {
    repository: 'raw',
    files: ['dist/*.tgz', 'out/app.zip'],
    targetPath: '',
    flat: true,
    properties: { team: 'core', note: 'a,b' },
  });
  assert.throws(() => parse({ ...base, 'upload-repository': 'raw', 'upload-files': 'a', 'upload-properties': 'novalue' }), /key=value/);
});

test('bundle defaults to the repository name and the tag, and needs something to add', () => {
  const base = { 'server-url': 'https://x', bundle: 'true' };
  assert.throws(() => parse(base), /bundle-version is required/);
  const tagEnv = { ...env, GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'v1.2.3' };
  const i = parse({ ...base, 'bundle-pipeline': 'release', 'gpg-key': 'ABCD' }, tagEnv);
  assert.deepEqual(i.bundle, {
    name: 'widgets',
    version: 'v1.2.3',
    description: '',
    pipeline: 'release',
    repository: '',
    paths: [],
    fromBuild: true,
    gpgKey: 'ABCD',
  });
  assert.deepEqual(i.bundleRef, { name: 'widgets', version: 'v1.2.3' });
  assert.throws(() => parse({ ...base, 'bundle-version': '1', 'bundle-from-build': 'false' }), /build-name and build-number.*or bundle-paths/);
  assert.throws(() => parse({ ...base, 'bundle-version': '1', 'bundle-paths': 'a/b' }), /bundle-repository/);
  const withPaths = parse({ ...base, 'bundle-version': '1', 'bundle-paths': 'a/b\nc/d', 'upload-repository': 'raw' });
  assert.deepEqual(withPaths.bundle?.paths, ['a/b', 'c/d']);
  assert.equal(withPaths.bundle?.repository, 'raw');
});

test('promote: a bundle needs a stage, copy and move need source, target and a selector', () => {
  const base = { 'server-url': 'https://x', promote: 'true', 'bundle-version': '1.0.0' };
  assert.throws(() => parse(base), /promote-stage is required/);
  const bundle = parse({ ...base, 'promote-stage': 'prod' });
  assert.equal(bundle.promote?.type, 'bundle');
  assert.equal(bundle.promote?.dryRun, 'first');
  assert.deepEqual(bundle.bundleRef, { name: 'widgets', version: '1.0.0' });

  const copy = { ...base, 'promote-type': 'copy' };
  assert.throws(() => parse(copy), /promote-source and promote-target/);
  assert.throws(() => parse({ ...copy, 'promote-source': 'a', 'promote-target': 'b' }), /promote-packages/);
  const ok = parse({ ...copy, 'promote-source': 'a', 'promote-target': 'b', 'promote-packages': 'left-pad@1.3.0\nlodash@4.17.21', 'promote-dry-run': 'only' });
  assert.deepEqual(ok.promote?.packages, ['left-pad@1.3.0', 'lodash@4.17.21']);
  assert.equal(ok.promote?.dryRun, 'only');
  assert.equal(ok.bundleRef, undefined);
  assert.throws(() => parse({ ...copy, 'promote-source': 'a', 'promote-target': 'b', 'promote-packages': 'x@1', 'promote-path': 'p' }), /promote-path needs promote-sha256/);
  assert.throws(() => parse({ ...base, 'promote-type': 'sync' }), /promote-type/);
});

test('check needs a repository and lockfiles; fail-on-vulnerable implies the vulnerability listing', () => {
  const base = { 'server-url': 'https://x', check: 'true' };
  assert.throws(() => parse(base), /check-repository is required/);
  assert.throws(() => parse({ ...base, 'check-repository': 'npm-all' }), /check-lockfile is required/);
  const i = parse({ ...base, 'check-repository': 'npm-all', 'check-lockfile': 'package-lock.json\nweb/yarn.lock', 'check-fail-on-vulnerable': 'true' });
  assert.deepEqual(i.check, {
    repository: 'npm-all',
    lockfiles: ['package-lock.json', 'web/yarn.lock'],
    noDev: false,
    fetch: false,
    vulnerabilities: true,
    failOnVulnerable: true,
    failOnUnknown: false,
    fail: true,
  });
  assert.equal(parse({ ...base, 'check-repository': 'r', 'check-lockfile': 'l', 'check-fail': 'false' }).check?.fail, false);
});
