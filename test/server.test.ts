// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { graceSeconds } from '../src/lib/grace.ts';
import { parseMetrics, sumMetric } from '../src/lib/metrics.ts';
import { serverEnv, type ServerConfig } from '../src/lib/server.ts';
import { findIncompletePublication, findProblems, parseLog, redact } from '../src/lib/serverlog.ts';
import { snapshotKeys } from '../src/lib/snapshot.ts';
import { archiveName, findChecksum } from '../src/lib/sums.ts';

const cfg: ServerConfig = {
  binary: '/x/openartifact',
  host: '127.0.0.1',
  port: 8080,
  logFile: '/x/log',
  storagePath: '/x/blobs',
  storageOptions: { publish: 'false', concurrentJobs: '3' },
  shutdownTimeoutSec: 150,
  resultsUrl: 'https://results-receiver.actions.githubusercontent.com/',
  tokenFile: '/x/token',
  adminPasswordFile: '/x/pw',
  db: { port: 5433, user: 'oa', password: 'pw', database: 'artifact_repo' },
  baseEnv: { PATH: '/usr/bin' },
};

test('the server gets the token as a file path and nothing else of the job environment', () => {
  process.env['ACTIONS_RUNTIME_TOKEN'] = 'super-secret-runtime-token';
  process.env['GITHUB_TOKEN'] = 'ghs_secret';
  const env = serverEnv(cfg);
  assert.equal(env['ACTIONS_RUNTIME_TOKEN_FILE'], '/x/token');
  assert.equal(env['ACTIONS_RUNTIME_TOKEN'], undefined);
  assert.equal(env['GITHUB_TOKEN'], undefined);
  assert.equal(env['STORAGE_BACKEND'], 'github-actions');
  assert.equal(env['STORAGE_OPTIONS'], 'publish=false,concurrentJobs=3');
  assert.ok(!JSON.stringify(env).includes('super-secret-runtime-token'));
});

test('the publication warning of the shutdown flush is recognised with its count', () => {
  const log = [
    '{"level":"info","message":"Server stopped successfully"}',
    '{"level":"warn","message":"GitHub cache publication incomplete; local blobs retained","error":"github-actions: 37 local blobs remain unpublished: rate limited"}',
  ].join('\n');
  const found = findIncompletePublication(parseLog(log));
  assert.equal(found?.unpublished, 37);
  assert.equal(findIncompletePublication(parseLog('{"level":"info","message":"ok"}')), undefined);
});

test('expected startup warnings are not reported as problems, others are', () => {
  const lines = parseLog(
    [
      '{"level":"warn","message":"OPENARTIFACT_SECRET_KEY not set: webhook secrets are NOT encrypted"}',
      '{"level":"warn","message":"GitHub cache unavailable; local storage remains usable","error":"401"}',
      'panic: boom',
    ].join('\n'),
  );
  assert.deepEqual(
    findProblems(lines).map((l) => l.message),
    ['GitHub cache unavailable; local storage remains usable', 'panic: boom'],
  );
});

test('signed blob URL parameters are redacted from echoed log lines', () => {
  const line = '{"error":"GET https://acct.blob.core.windows.net/c/b?sv=2023&se=2026&sig=AbC%2Bdef&sp=r failed"}';
  const out = redact(line);
  assert.ok(!out.includes('AbC'));
  assert.match(out, /sig=\*\*\*/);
});

test('snapshot keys carry version, postgres major and ref; each save key is unique per run', () => {
  const base = { prefix: 'p', os: 'Linux', version: '0.27.0', pgMajor: 16, defaultBranch: 'main', runId: '10', runAttempt: '1' };
  const pr = snapshotKeys({ ...base, ref: 'refs/pull/7/merge' });
  assert.equal(pr.save, 'p-Linux-v0.27.0-pg16-refs/pull/7/merge-10-1');
  assert.deepEqual(pr.restore, ['p-Linux-v0.27.0-pg16-refs/pull/7/merge-', 'p-Linux-v0.27.0-pg16-refs/heads/main-']);
  const main = snapshotKeys({ ...base, ref: 'refs/heads/main' });
  assert.deepEqual(main.restore, ['p-Linux-v0.27.0-pg16-refs/heads/main-']);
  assert.notEqual(main.save, snapshotKeys({ ...base, ref: 'refs/heads/main', runId: '11' }).save);
});

test('checksum lookup and archive names', () => {
  const sums = `${'a'.repeat(64)}  oa_0.27.0_linux_amd64.tar.gz\n${'b'.repeat(64)}  openartifact_0.27.0_linux_amd64.tar.gz\n`;
  assert.equal(findChecksum(sums, 'openartifact_0.27.0_linux_amd64.tar.gz'), 'b'.repeat(64));
  assert.equal(findChecksum(sums, 'nope.tar.gz'), undefined);
  assert.equal(archiveName('0.27.0', 'x64'), 'openartifact_0.27.0_linux_amd64.tar.gz');
  assert.equal(archiveName('0.27.0', 'arm64'), 'openartifact_0.27.0_linux_arm64.tar.gz');
  assert.throws(() => archiveName('0.27.0', 'ia32'), /unsupported architecture/);
});

test('metrics parsing sums matching label sets', () => {
  const text = [
    '# HELP x',
    'openartifact_blob_operation_duration_seconds_count{operation="get",result="ok"} 7',
    'openartifact_blob_operation_duration_seconds_count{operation="get",result="miss"} 2',
    'openartifact_blob_operation_duration_seconds_count{operation="put",result="ok"} 3',
  ].join('\n');
  const s = parseMetrics(text);
  assert.equal(sumMetric(s, 'openartifact_blob_operation_duration_seconds_count', { operation: 'get' }), 9);
  assert.equal(sumMetric(s, 'openartifact_blob_operation_duration_seconds_count', { result: 'ok' }), 10);
});

test('publish grace is zero for a warm job and bounded for a large first upload', () => {
  assert.equal(graceSeconds({ puts: 0, publishers: 1, elapsedSec: 60, maxSec: 900 }), 0);
  // 100 blobs need ~88s: the 120s final flush covers it.
  assert.equal(graceSeconds({ puts: 100, publishers: 1, elapsedSec: 0, maxSec: 900 }), 0);
  // 500 blobs need ~440s; 60s already elapsed and 120s of final flush remain.
  const grace = graceSeconds({ puts: 500, publishers: 1, elapsedSec: 60, maxSec: 900 });
  assert.ok(grace >= 260 && grace <= 261, `grace ${grace}`);
  assert.equal(graceSeconds({ puts: 5000, publishers: 1, elapsedSec: 60, maxSec: 300 }), 300);
});
