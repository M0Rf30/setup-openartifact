// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { installOa, oaAsset, versionFromTagLocation } from '../src/lib/oarelease.ts';
import { compareVersions } from '../src/lib/version.ts';

test('oa release assets follow the release naming on every runner platform', () => {
  assert.deepEqual(oaAsset('0.27.0', 'linux', 'x64'), { file: 'oa_0.27.0_linux_amd64.tar.gz', binary: 'oa', zip: false });
  assert.equal(oaAsset('0.27.0', 'linux', 'arm64').file, 'oa_0.27.0_linux_arm64.tar.gz');
  assert.equal(oaAsset('0.27.0', 'darwin', 'arm64').file, 'oa_0.27.0_darwin_arm64.tar.gz');
  assert.equal(oaAsset('0.27.0', 'darwin', 'x64').file, 'oa_0.27.0_darwin_amd64.tar.gz');
  assert.deepEqual(oaAsset('0.27.0', 'win32', 'x64'), { file: 'oa_0.27.0_windows_amd64.zip', binary: 'oa.exe', zip: true });
  assert.equal(oaAsset('0.27.0', 'win32', 'arm64').file, 'oa_0.27.0_windows_arm64.zip');
  assert.throws(() => oaAsset('0.27.0', 'freebsd', 'x64'), /unsupported platform/);
  assert.throws(() => oaAsset('0.27.0', 'linux', 'ia32'), /unsupported architecture/);
});

test('the latest release comes from the redirect of /releases/latest', () => {
  assert.equal(versionFromTagLocation('https://github.com/openartifact/openartifact/releases/tag/v0.27.0'), '0.27.0');
  assert.equal(versionFromTagLocation('/openartifact/openartifact/releases/tag/v1.2.30?x=1'), '1.2.30');
  assert.equal(versionFromTagLocation('https://github.com/login'), undefined);
});

test('versions compare numerically, not as strings', () => {
  assert.ok(compareVersions('0.9.0', '0.25.0') < 0);
  assert.ok(compareVersions('0.27.0', '0.26.5') > 0);
  assert.equal(compareVersions('0.27.0', '0.27'), 0);
  assert.equal(compareVersions('0.27.0-rc1', '0.27.0'), 0);
});

test('a cached oa is reused only when it matches the pinned digest', async () => {
  const digest = 'ab'.repeat(32);
  const cache = mkdtempSync(join(tmpdir(), 'oa-toolcache-'));
  const dir = join(cache, 'oa', '0.27.0', process.arch);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '.sha256'), `${digest}\n`);
  writeFileSync(`${dir}.complete`, '');
  process.env['RUNNER_TOOL_CACHE'] = cache;
  process.env['RUNNER_TEMP'] = cache;
  try {
    const hit = await installOa({ version: '0.27.0', expectedSha: digest.toUpperCase() });
    assert.equal(hit.cached, true);
    assert.equal(hit.sha256, digest);
    await assert.rejects(installOa({ version: '0.27.0', expectedSha: '00'.repeat(32) }), /sha256 mismatch for the cached/);
  } finally {
    delete process.env['RUNNER_TOOL_CACHE'];
    delete process.env['RUNNER_TEMP'];
  }
});
