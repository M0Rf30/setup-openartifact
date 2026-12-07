// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseConnectInputs } from '../src/lib/connectinputs.ts';
import { renderSummary } from '../src/lib/connectsummary.ts';
import type { RunResult } from '../src/lib/exec.ts';
import { checkArgs, runOps, uploadArgs, unsupportedOps, type OaRunner } from '../src/lib/ops.ts';

const env = { GITHUB_REPOSITORY: 'acme/widgets', GITHUB_RUN_NUMBER: '7', GITHUB_SHA: 'deadbeef', GITHUB_RUN_ID: '1' };
const inputs = (i: Record<string, string>) => parseConnectInputs((n) => ({ 'server-url': 'https://oa', ...i })[n] ?? '', env);

/** Narrows an optional value the test knows is there. */
function need<T>(value: T | undefined): T {
  assert.ok(value !== undefined);
  return value;
}

const ok = (doc: unknown): RunResult => ({ code: 0, stdout: JSON.stringify(doc), stderr: '' });
const fail = (code: number, stderr: string, doc?: unknown): RunResult => ({ code, stdout: doc ? JSON.stringify(doc) : '', stderr });

/** Answers by the first words of the command line and records every call. */
function fake(answers: Record<string, RunResult | (() => RunResult)>): { run: OaRunner; calls: string[][] } {
  const calls: string[][] = [];
  const run: OaRunner = async (args) => {
    calls.push(args);
    for (const key of Object.keys(answers).sort((a, b) => b.length - a.length)) {
      if (args.join(' ').startsWith(key)) {
        const a = answers[key];
        return typeof a === 'function' ? a() : need(a);
      }
    }
    throw new Error(`unexpected oa call: ${args.join(' ')}`);
  };
  return { run, calls };
}

test('check arguments: vulnerability flags collapse into the strongest one', () => {
  const op = inputs({ check: 'true', 'check-repository': 'npm-all', 'check-lockfile': 'package-lock.json', 'check-no-dev': 'true', 'check-fetch': 'true', 'check-fail-on-vulnerable': 'true', 'check-fail-on-unknown': 'true' }).check;
  assert.ok(op);
  assert.deepEqual(checkArgs(op, 'package-lock.json'), ['check', 'npm-all', '--lockfile', 'package-lock.json', '--no-dev', '--fetch', '--fail-on-vulnerable', '--fail-on-unknown']);
  assert.ok(checkArgs({ ...op, failOnVulnerable: false }, 'x').includes('--vulnerabilities'));
});

test('upload arguments carry the build metadata that bundle --from-build matches on', () => {
  const i = inputs({ upload: 'true', 'upload-repository': 'raw', 'upload-files': 'a.txt\nb/*.zip', 'upload-target-path': 'v1/', 'upload-properties': 'k=v' });
  assert.deepEqual(uploadArgs(need(i.upload), i.build), [
    'upload', 'raw', 'a.txt', 'b/*.zip', '--target-path', 'v1/', '--property', 'k=v',
    '--build-name', 'acme/widgets', '--build-number', '7', '--build-url', 'https://github.com/acme/widgets/actions/runs/1', '--vcs-revision', 'deadbeef',
  ]);
});

test('a failed check carries its report and stops the later steps when it may fail the job', async () => {
  const report = { repository: 'npm-all', lockfile: 'package-lock.json', summary: { available: 3, held: 1, not_found: 0, unknown: 0 } };
  const f = fake({ check: fail(1, '', report) });
  const i = inputs({ check: 'true', 'check-repository': 'npm-all', 'check-lockfile': 'package-lock.json', upload: 'true', 'upload-repository': 'raw', 'upload-files': 'a' });
  const res = await runOps(i, f.run);
  assert.equal(res.check, 'failed');
  assert.match(res.failure ?? '', /does not serve/);
  assert.equal(res.reports[0]?.summary['held'], 1);
  assert.equal(f.calls.length, 1);

  const lenient = await runOps(inputs({ check: 'true', 'check-fail': 'false', 'check-repository': 'r', 'check-lockfile': 'l', upload: 'true', 'upload-repository': 'raw', 'upload-files': 'a' }), fake({ check: fail(1, '', report), upload: ok({ uploaded: [{ repo: 'raw', path: 'a', sha256: 'ab', size: 1, url: 'u' }] }) }).run);
  assert.equal(lenient.check, 'failed');
  assert.equal(lenient.failure, undefined);
  assert.equal(lenient.uploaded.length, 1);
});

test('a check that prints no report is an error, not a verdict', async () => {
  const res = await runOps(inputs({ check: 'true', 'check-repository': 'r', 'check-lockfile': 'missing.lock' }), fake({ check: fail(1, 'Error: open missing.lock: no such file') }).run);
  assert.match(res.failure ?? '', /oa check missing\.lock failed \(exit 1\): Error: open missing\.lock/);
});

test('upload failures surface the error of the JSON document', async () => {
  const res = await runOps(inputs({ upload: 'true', 'upload-repository': 'raw', 'upload-files': 'a' }), fake({ upload: fail(1, 'x', { uploaded: [], error: 'repository raw: forbidden' }) }).run);
  assert.equal(res.failure, 'oa upload failed: repository raw: forbidden');
});

test('bundle: create, add the build, seal; a re-run completes a draft and leaves a sealed bundle alone', async () => {
  const i = inputs({ bundle: 'true', 'bundle-version': '1.0.0', 'bundle-pipeline': 'rel', 'bundle-description': 'd', 'gpg-key': 'K' });
  const fresh = fake({
    'bundle show': fail(1, 'not found'),
    'bundle create': ok({ bundle: 'widgets', version: '1.0.0', state: 'draft' }),
    'bundle add': ok({ bundle: 'widgets', version: '1.0.0', state: 'draft', added: 2 }),
    'bundle seal': ok({ bundle: 'widgets', version: '1.0.0', state: 'sealed' }),
  });
  const res = await runOps(i, fresh.run);
  assert.equal(res.bundle?.state, 'sealed');
  assert.deepEqual(fresh.calls.slice(1), [
    ['bundle', 'create', 'widgets', '1.0.0', '--description', 'd', '--pipeline', 'rel'],
    ['bundle', 'add', 'widgets', '1.0.0', '--from-build', 'acme/widgets/7'],
    ['bundle', 'seal', 'widgets', '1.0.0', '--gpg-key', 'K'],
  ]);

  const draft = fake({ 'bundle show': ok({ bundle: 'widgets', version: '1.0.0', state: 'draft' }), 'bundle add': ok({ state: 'draft' }), 'bundle seal': ok({ bundle: 'widgets', version: '1.0.0', state: 'sealed' }) });
  await runOps(i, draft.run);
  assert.ok(!draft.calls.some((c) => c[1] === 'create'));

  const sealed = fake({ 'bundle show': ok({ bundle: 'widgets', version: '1.0.0', state: 'sealed' }) });
  const again = await runOps(i, sealed.run);
  assert.equal(again.bundle?.state, 'sealed');
  assert.equal(sealed.calls.length, 1);
});

test('promoting a bundle checks that it is sealed first; only-dry-run stops there', async () => {
  const i = inputs({ promote: 'true', 'bundle-version': '1.0.0', 'promote-stage': 'prod', 'promote-notes': 'go', 'promote-target': 'releases' });
  const f = fake({
    'bundle show': ok({ bundle: 'widgets', version: '1.0.0', state: 'sealed', items: [{}, {}] }),
    promote: ok({ bundle: 'widgets', version: '1.0.0', state: 'sealed', current_stage: 'prod', promoted: { stage: 'prod', target_repo: 'releases', items: 2, copied: 2, existing: 0, replaced: 0 } }),
  });
  const res = await runOps(i, f.run);
  assert.deepEqual(f.calls[1], ['promote', 'widgets', '1.0.0', '--stage', 'prod', '--target-repo', 'releases', '--notes', 'go']);
  assert.equal(res.bundle?.current_stage, 'prod');

  const draft = await runOps(i, fake({ 'bundle show': ok({ bundle: 'widgets', version: '1.0.0', state: 'draft' }) }).run);
  assert.match(draft.failure ?? '', /is a draft/);

  const only = fake({ 'bundle show': ok({ bundle: 'widgets', version: '1.0.0', state: 'sealed' }) });
  await runOps({ ...i, promote: { ...need(i.promote), dryRun: 'only' } }, only.run);
  assert.equal(only.calls.length, 1);
});

test('copy runs a dry run first; only stops after it; off skips it', async () => {
  const i = inputs({ promote: 'true', 'promote-type': 'copy', 'promote-source': 'npm-stage', 'promote-target': 'npm-prod', 'promote-packages': 'left-pad@1.3.0', 'bundle-version': 'x' });
  const doc = (dry: boolean) => ok({ operation: 'copy', source: 'npm-stage', target: 'npm-prod', dry_run: dry, copied: 1, existing: 0, replaced: 0 });
  const answers = { 'cp npm-stage npm-prod left-pad@1.3.0 --dry-run': doc(true), 'cp npm-stage npm-prod left-pad@1.3.0': doc(false) };

  const first = fake(answers);
  const res = await runOps(i, first.run);
  assert.deepEqual(first.calls.map((c) => c.includes('--dry-run')), [true, false]);
  assert.equal(res.transfers.length, 2);

  const only = fake(answers);
  await runOps({ ...i, promote: { ...need(i.promote), dryRun: 'only' } }, only.run);
  assert.equal(only.calls.length, 1);

  const off = fake(answers);
  await runOps({ ...i, promote: { ...need(i.promote), dryRun: 'off', type: 'move' } }, off.run);
  assert.deepEqual(off.calls, [['mv', 'npm-stage', 'npm-prod', 'left-pad@1.3.0']]);
});

test('operations the installed oa is too old for are named before anything runs', () => {
  const i = inputs({ promote: 'true', 'promote-type': 'move', 'promote-source': 'a', 'promote-target': 'b', 'promote-packages': 'p@1', 'bundle-version': 'x', check: 'true', 'check-repository': 'r', 'check-lockfile': 'l', 'check-fail-on-vulnerable': 'true' });
  assert.deepEqual(unsupportedOps(i, '0.25.1'), ['promote (move) needs oa 0.26.0 or newer', 'check vulnerabilities needs oa 0.27.0 or newer']);
  assert.deepEqual(unsupportedOps(i, '0.27.0'), []);
});

test('the summary tables hold results and no credential', () => {
  const md = renderSummary({
    serverUrl: 'https://oa',
    auth: 'oidc',
    expiresAt: '2030-01-01T00:00:00Z',
    oaVersion: '0.27.0',
    clients: [{ client: 'npm', repository: 'npm-all', baseUrl: 'https://oa/repos/npm-all' }],
    ops: {
      check: 'failed',
      reports: [{ repository: 'npm-all', lockfile: 'package-lock.json', summary: { available: 2, held: 0, not_found: 1, unknown: 0 }, vulnerabilities: 'checked', vulnerable: 1, results: [{ package: 'minimist', version: '0.0.8', status: 'available', vulnerabilities: [{ id: 'GHSA-xvch-5gv4-984h', severity: 'critical' }] }] }],
      uploaded: [{ repo: 'raw', path: 'a|b', sha256: 'abcdef0123456789', size: 3, url: 'u' }],
      transfers: [],
      log: [],
      failure: 'x',
    },
  });
  assert.match(md, /GitHub OIDC exchange, token valid until 2030/);
  assert.match(md, /\| minimist \| 0\.0\.8 \| available \| GHSA-xvch-5gv4-984h \(critical\) \|/);
  assert.match(md, /\| raw \| a\\\|b \| abcdef012345 \| 3 \|/);
  assert.match(md, /\*\*Check: failed\*\*/);
});
