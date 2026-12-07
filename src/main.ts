// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import * as core from '@actions/core';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyManifest, mintAdminToken } from './lib/api.ts';
import { clientEnv, clientUrls, mavenSettings } from './lib/clients.ts';
import { run, since } from './lib/exec.ts';
import { readInputs } from './lib/inputs.ts';
import { parseRepositories, pickRepos } from './lib/manifest.ts';
import { findPostgres, restoreDump, startPostgres } from './lib/postgres.ts';
import { installServer } from './lib/release.ts';
import { startServer, waitReady } from './lib/server.ts';
import { restoreSnapshot, snapshotFile, snapshotKeys } from './lib/snapshot.ts';
import { saveState, type State } from './lib/state.ts';

async function main(): Promise<void> {
  const t0 = Date.now();
  const timings: Record<string, number> = {};
  const lap = (name: string, from: number) => {
    timings[name] = since(from);
  };

  if (process.platform !== 'linux') throw new Error('setup-openartifact runs on Linux runners only');
  const inputs = readInputs();
  // Fail on a bad manifest before anything is started.
  const refs = parseRepositories(inputs.repositories);
  const picked = pickRepos(refs, inputs.repoOverrides);

  const runtimeToken = process.env['ACTIONS_RUNTIME_TOKEN'];
  const resultsUrl = process.env['ACTIONS_RESULTS_URL'];
  if (!runtimeToken || !resultsUrl) {
    throw new Error('ACTIONS_RUNTIME_TOKEN / ACTIONS_RESULTS_URL are not available: this must run as a JavaScript action step of a GitHub Actions job');
  }
  core.setSecret(runtimeToken);

  const runnerTemp = process.env['RUNNER_TEMP'] ?? os.tmpdir();
  const root = await mkdtemp(path.join(runnerTemp, 'setup-openartifact-'));
  // mkdtemp is 0700 already; everything below holds credentials or private data.
  const storagePath = path.join(root, 'blobs');
  const tmpDir = path.join(root, 'tmp');
  await mkdir(storagePath, { mode: 0o700 });
  await mkdir(tmpDir, { mode: 0o700 });
  const tokenFile = path.join(root, 'actions-runtime-token');
  await writeFile(tokenFile, runtimeToken, { mode: 0o600, flag: 'wx' });
  const adminPassword = randomBytes(24).toString('base64url');
  core.setSecret(adminPassword);
  const adminPasswordFile = path.join(root, 'admin-password');
  await writeFile(adminPasswordFile, `${adminPassword}\n`, { mode: 0o600, flag: 'wx' });
  const logFile = path.join(root, 'openartifact.log');

  const toolCache = process.env['RUNNER_TOOL_CACHE'] ?? path.join(os.homedir(), '.cache');
  const origin = `http://${inputs.host === '0.0.0.0' ? '127.0.0.1' : inputs.host}:${inputs.port}`;

  // The download, the cluster start and the snapshot restore do not depend on each other.
  const pgFound = findPostgres();
  const keys = snapshotKeys({
    prefix: inputs.snapshotPrefix,
    os: process.env['RUNNER_OS'] ?? 'Linux',
    version: inputs.version,
    pgMajor: pgFound.major,
    ref: process.env['GITHUB_REF'] ?? 'refs/heads/main',
    defaultBranch: inputs.defaultBranch,
    runId: process.env['GITHUB_RUN_ID'] ?? String(Date.now()),
    runAttempt: process.env['GITHUB_RUN_ATTEMPT'] ?? '1',
  });
  const dumpFile = snapshotFile(runnerTemp);
  await mkdir(path.dirname(dumpFile), { recursive: true });

  const tPar = Date.now();
  const [bins, pg, restoredKey] = await Promise.all([
    (async () => {
      const t = Date.now();
      const b = await installServer({
        version: inputs.version,
        dest: path.join(toolCache, 'openartifact', inputs.version, process.arch),
        ...(inputs.sha256 ? { expectedSha: inputs.sha256 } : {}),
      });
      lap('download', t);
      return b;
    })(),
    (async () => {
      const t = Date.now();
      const p = await startPostgres(root);
      lap('postgres', t);
      return p;
    })(),
    (async () => {
      if (!inputs.snapshot) return undefined;
      const t = Date.now();
      const hit = await restoreSnapshot(dumpFile, keys);
      lap('snapshot-restore', t);
      return hit;
    })(),
  ]);
  lap('parallel-setup', tPar);
  core.info(`openartifact ${inputs.version} ${bins.cached ? '(cached)' : `(sha256 ${bins.sha256.slice(0, 12)}…)`}, postgres ${pg.major} on :${pg.port}`);

  const state: State = {
    root,
    version: inputs.version,
    pid: 0,
    ready: false,
    origin,
    logFile,
    storagePath,
    publish: inputs.publish,
    publishMode: inputs.publishMode,
    publishGraceSec: inputs.publishGraceSec,
    publishers: Number(inputs.concurrentPublishers || inputs.concurrentJobs),
    failOnUnpublished: inputs.failOnUnpublished,
    shutdownTimeoutSec: inputs.shutdownTimeoutSec,
    snapshotFile: inputs.snapshot ? dumpFile : undefined,
    snapshotSaveKey: inputs.snapshot ? keys.save : undefined,
    snapshotRestored: restoredKey,
    pg: { binDir: pg.binDir, dataDir: pg.dataDir, port: pg.port, user: pg.user, database: pg.database, passFile: pg.passFile, major: pg.major },
    readyAt: 0,
    timings,
  };
  saveState(state);

  if (restoredKey) {
    const t = Date.now();
    core.info(`restoring the database snapshot ${restoredKey}`);
    await restoreDump(pg, dumpFile);
    // The snapshot holds the previous job's (hashed) admin credentials: replace the password so this job can log in.
    await run(bins.resetpw, [], {
      env: {
        PATH: process.env['PATH'] ?? '/usr/bin:/bin',
        DB_HOST: '127.0.0.1',
        DB_PORT: String(pg.port),
        DB_USER: pg.user,
        DB_PASSWORD: pg.password,
        DB_NAME: pg.database,
        DB_SSLMODE: 'disable',
        OPENARTIFACT_RESET_PASSWORD: adminPassword,
      },
    });
    lap('snapshot-load', t);
  } else if (inputs.snapshot) {
    core.info('no database snapshot found: starting with an empty database');
  }

  const storageOptions: Record<string, string> = {
    publish: String(inputs.publish),
    concurrentJobs: inputs.concurrentJobs,
  };
  if (inputs.publish) storageOptions['publishMode'] = inputs.publishMode;
  if (inputs.concurrentPublishers) storageOptions['concurrentPublishers'] = inputs.concurrentPublishers;
  Object.assign(storageOptions, inputs.storageOptions);

  const tServer = Date.now();
  const pid = startServer({
    binary: bins.server,
    host: inputs.host,
    port: inputs.port,
    logFile,
    storagePath,
    storageOptions,
    shutdownTimeoutSec: inputs.shutdownTimeoutSec,
    resultsUrl,
    tokenFile,
    adminPasswordFile,
    db: { port: pg.port, user: pg.user, password: pg.password, database: pg.database },
    baseEnv: {
      PATH: process.env['PATH'] ?? '/usr/bin:/bin',
      HOME: process.env['HOME'] ?? root,
      LANG: 'C.UTF-8',
      TMPDIR: tmpDir,
    },
  });
  state.pid = pid;
  saveState(state);
  await waitReady(origin, pid, logFile);
  lap('server-ready', tServer);

  const tApply = Date.now();
  const token = await mintAdminToken(origin, adminPassword, `setup-openartifact-${process.env['GITHUB_RUN_ID'] ?? 'local'}`);
  core.setSecret(token);
  const applied = await applyManifest(origin, token, inputs.repositories);
  lap('apply', tApply);
  for (const item of applied.items ?? []) core.info(`${item.action} ${item.kind}/${item.name}${item.result ? ` (${item.result})` : ''}`);

  for (const ref of Object.values(picked)) {
    if (!ref.isPublic) core.warning(`Repository ${ref.name} is not public: clients configured by this action send no credentials and will get 401.`);
  }

  const urls = clientUrls(origin, picked);
  if (inputs.configureClients) {
    for (const [k, v] of Object.entries(clientEnv(urls))) core.exportVariable(k, v);
  }
  if (inputs.maven) {
    if (!urls.maven) {
      core.warning('maven: true, but the manifest has no maven proxy or group repository');
    } else {
      const m2 = path.join(os.homedir(), '.m2');
      const settings = path.join(m2, 'settings.xml');
      if (existsSync(settings)) {
        core.warning(`${settings} exists: not overwritten. Use the maven-mirror output in your own settings.`);
      } else {
        await mkdir(m2, { recursive: true });
        await writeFile(settings, mavenSettings(urls.maven));
      }
    }
  }

  core.setOutput('url', urls.origin);
  core.setOutput('npm-registry', urls.npm ?? '');
  core.setOutput('pypi-index', urls.pypi ?? '');
  core.setOutput('goproxy', urls.go ?? '');
  core.setOutput('maven-mirror', urls.maven ?? '');
  core.setOutput('docker-registry', urls.dockerRegistry ?? '');
  core.setOutput('docker-prefix', urls.dockerPrefix ?? '');
  core.setOutput('storage-path', storagePath);
  core.setOutput('log-file', logFile);
  core.setOutput('snapshot-restored', restoredKey ? 'true' : 'false');
  core.setOutput('snapshot-key', restoredKey ?? '');
  core.setOutput('startup-seconds', String(since(t0)));

  state.ready = true;
  state.readyAt = Date.now();
  state.timings = timings;
  timings['total'] = since(t0);
  saveState(state);
  core.info(
    `OpenArtifact ready at ${origin} in ${timings['total']}s ` +
      `(download ${timings['download']}s, postgres ${timings['postgres']}s, snapshot restore ${timings['snapshot-restore'] ?? '-'}s, ` +
      `snapshot load ${timings['snapshot-load'] ?? '-'}s, server ${timings['server-ready']}s, apply ${timings['apply']}s)`,
  );
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  core.setFailed(message);
});
