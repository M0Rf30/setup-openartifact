// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import * as core from '@actions/core';
import { readFileSync, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { scrapeMetrics } from './lib/api.ts';
import { since } from './lib/exec.ts';
import { dumpDatabase, stopPostgres } from './lib/postgres.ts';
import { isAlive, stopServer, tailLog } from './lib/server.ts';
import { findIncompletePublication, findProblems, parseLog, redact } from './lib/serverlog.ts';
import { parseMetrics, sumMetric } from './lib/metrics.ts';
import { processIo, waitUntilIdle } from './lib/idle.ts';
import { saveSnapshot } from './lib/snapshot.ts';
import { loadState } from './lib/state.ts';

interface BlobCounters {
  rows: Map<string, number>;
  puts: number;
}

async function blobCounters(origin: string): Promise<BlobCounters | undefined> {
  try {
    const samples = parseMetrics(await scrapeMetrics(origin));
    const rows = new Map<string, number>();
    for (const s of samples) {
      if (s.name === 'openartifact_blob_operation_duration_seconds_count') {
        const key = `${s.labels['operation'] ?? '?'}/${s.labels['result'] ?? '?'}`;
        rows.set(key, (rows.get(key) ?? 0) + s.value);
      }
    }
    return { rows, puts: sumMetric(samples, 'openartifact_blob_operation_duration_seconds_count', { operation: 'put', result: 'ok' }) };
  } catch {
    return undefined;
  }
}

async function post(): Promise<void> {
  const state = loadState();
  if (!state) {
    core.info('setup-openartifact: nothing was started');
    return;
  }
  const rows: string[][] = [];
  const t0 = Date.now();

  if (state.ready) {
    const counters = await blobCounters(state.origin);
    if (counters) {
      for (const [k, v] of counters.rows) {
        core.info(`blob ${k}: ${v}`);
        rows.push([`blob ${k}`, String(v)]);
      }
      // Immediate publishing keeps uploading while the job runs; a large first
      // warm-up needs more time than the bounded shutdown flush gives it.
      rows.push(['new blobs stored', String(counters.puts)]);
      if (state.publish && state.publishMode === 'immediate' && state.publishGraceSec > 0 && counters.puts > 0 && isAlive(state.pid)) {
        core.info(`publish-grace: waiting up to ${state.publishGraceSec}s for ${counters.puts} new blobs to upload`);
        const result = await waitUntilIdle({
          maxSec: state.publishGraceSec,
          windowSec: 60,
          thresholdBytes: 256 * 1024,
          io: () => processIo(state.pid),
          alive: () => isAlive(state.pid),
          pollMs: 2000,
          onSample: (at, bytes) => core.info(`publish-grace: ${at}s, server I/O ${Math.round(bytes / 1024)} KiB in the last interval`),
        });
        core.info(`publish-grace: ${result.reason} after ${result.waitedSec}s`);
        rows.push(['publish grace', `${result.waitedSec}s (${result.reason})`]);
      }
    }
  }

  let cleanExit = true;
  if (state.pid > 0) {
    core.startGroup('Stopping OpenArtifact (graceful shutdown flushes pending publication)');
    const tStop = Date.now();
    // The server flushes within SERVER_SHUTDOWN_TIMEOUT plus its own bounded publication window.
    cleanExit = await stopServer(state.pid, (state.shutdownTimeoutSec + 150) * 1000);
    rows.push(['shutdown seconds', String(since(tStop))]);
    core.endGroup();
    if (!cleanExit) core.warning('The OpenArtifact server did not exit within the shutdown window and was killed.');
  }

  let logText = '';
  try {
    logText = readFileSync(state.logFile, 'utf8');
  } catch {
    // no log
  }
  const lines = parseLog(logText);
  const incomplete = findIncompletePublication(lines);
  const problems = findProblems(lines);

  core.startGroup('OpenArtifact server log (warnings and errors; signatures redacted)');
  for (const p of problems.slice(0, 60)) core.info(redact(p.raw));
  if (problems.length === 0) core.info('no warnings or errors');
  core.endGroup();
  if (!state.ready || !cleanExit) {
    core.startGroup('OpenArtifact server log tail');
    core.info(tailLog(state.logFile, 80));
    core.endGroup();
  }

  let publishFailed = false;
  if (incomplete) {
    const n = incomplete.unpublished !== undefined ? `${incomplete.unpublished} blobs were not published` : 'some blobs were not published';
    const text = `OpenArtifact publication incomplete: ${n}. Later jobs will refetch them from upstream. ${incomplete.message}`;
    if (state.publish && state.failOnUnpublished) {
      publishFailed = true;
      core.error(text);
    } else {
      core.warning(text);
    }
    rows.push(['unpublished blobs', incomplete.unpublished !== undefined ? String(incomplete.unpublished) : 'some']);
  } else if (state.publish && state.ready) {
    rows.push(['unpublished blobs', '0']);
  }
  if (lines.some((l) => /GitHub cache unavailable/.test(l.message))) {
    core.warning('The GitHub Actions cache service was unreachable or refused the runtime token at startup; blobs were not shared.');
  }

  if (state.ready && state.publish && state.snapshotFile && state.snapshotSaveKey) {
    try {
      const tSnap = Date.now();
      await rm(state.snapshotFile, { force: true });
      await dumpDatabase(
        {
          ...state.pg,
          password: '',
        },
        state.snapshotFile,
      );
      const size = statSync(state.snapshotFile).size;
      const saved = await saveSnapshot(state.snapshotFile, state.snapshotSaveKey);
      rows.push(['database snapshot', `${saved ? 'saved' : 'key already reserved'} (${(size / 1024).toFixed(0)} KiB, ${since(tSnap)}s)`]);
      core.info(`database snapshot ${saved ? 'saved' : 'not saved (reserved)'} as ${state.snapshotSaveKey}`);
    } catch (err) {
      core.warning(`database snapshot not saved: ${err instanceof Error ? err.message : String(err)}`);
      rows.push(['database snapshot', 'FAILED']);
    }
  }

  try {
    await stopPostgres(state.pg);
  } catch (err) {
    core.warning(`postgres did not stop cleanly: ${err instanceof Error ? err.message : String(err)}`);
  }
  // The runtime token and admin password files go with the private directory.
  await rm(state.root, { recursive: true, force: true });

  const t = state.timings;
  const summaryRows: string[][] = [
    ['server', `OpenArtifact ${state.version}`],
    ['role', state.publish ? `publisher (${state.publishMode})` : 'reader'],
    ['snapshot restored', state.snapshotRestored ?? 'no'],
    ['startup total', `${t['total'] ?? '-'}s`],
    ['  download + verify', `${t['download'] ?? '-'}s`],
    ['  postgres initdb + start', `${t['postgres'] ?? '-'}s`],
    ['  snapshot cache restore', `${t['snapshot-restore'] ?? '-'}s`],
    ['  snapshot load', `${t['snapshot-load'] ?? '-'}s`],
    ['  server ready', `${t['server-ready'] ?? '-'}s`],
    ['  repositories apply', `${t['apply'] ?? '-'}s`],
    ...rows,
    ['post step', `${since(t0)}s`],
  ];
  await core.summary
    .addHeading('setup-openartifact', 3)
    .addTable([[{ data: 'Metric', header: true }, { data: 'Value', header: true }], ...summaryRows])
    .write();

  if (publishFailed) core.setFailed('blobs remain unpublished (fail-on-unpublished is set)');
}

post().catch((err: unknown) => {
  core.setFailed(err instanceof Error ? err.message : String(err));
});
