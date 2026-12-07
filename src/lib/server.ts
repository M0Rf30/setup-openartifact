// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { spawn } from 'node:child_process';
import { closeSync, openSync, readFileSync } from 'node:fs';
import { sleep } from './exec.ts';
import { redact } from './serverlog.ts';

export interface ServerConfig {
  binary: string;
  host: string;
  port: number;
  logFile: string;
  storagePath: string;
  storageOptions: Record<string, string>;
  shutdownTimeoutSec: number;
  resultsUrl: string;
  tokenFile: string;
  adminPasswordFile: string;
  db: { port: number; user: string; password: string; database: string };
  /** Environment the server inherits; the Actions runtime token is never part of it. */
  baseEnv: NodeJS.ProcessEnv;
}

/**
 * The server's whole environment. It is built from scratch rather than from
 * process.env: the job's other variables (GITHUB_TOKEN, secrets passed to this
 * step) have no business in a process that stays alive for the whole job, and
 * the runtime token travels only as the path of an owner-only file.
 */
export function serverEnv(cfg: ServerConfig): NodeJS.ProcessEnv {
  const options = Object.entries(cfg.storageOptions)
    .map(([k, v]) => `${k}=${v}`)
    .join(',');
  return {
    ...cfg.baseEnv,
    SERVER_HOST: cfg.host,
    SERVER_PORT: String(cfg.port),
    SERVER_SHUTDOWN_TIMEOUT: String(cfg.shutdownTimeoutSec),
    DB_HOST: '127.0.0.1',
    DB_PORT: String(cfg.db.port),
    DB_USER: cfg.db.user,
    DB_PASSWORD: cfg.db.password,
    DB_NAME: cfg.db.database,
    DB_SSLMODE: 'disable',
    STORAGE_BACKEND: 'github-actions',
    STORAGE_PATH: cfg.storagePath,
    STORAGE_OPTIONS: options,
    ACTIONS_RESULTS_URL: cfg.resultsUrl,
    ACTIONS_RUNTIME_TOKEN_FILE: cfg.tokenFile,
    OPENARTIFACT_BOOTSTRAP_ADMIN_PASSWORD_FILE: cfg.adminPasswordFile,
    // Loopback-only scrape endpoint; the job reads it for its own assertions.
    METRICS_ALLOW_ANONYMOUS: 'true',
    LOG_FORMAT: 'json',
    // A cache-only server: nothing here needs the daily feeds, the tier mover,
    // the disaster-recovery journal (its sidecars would be published as blobs)
    // or scanner database downloads.
    OPENARTIFACT_EXPLOIT_ENABLED: 'false',
    OPENARTIFACT_SCANNER_OFFLINE: 'true',
    OPENARTIFACT_TIERING_ENABLED: 'false',
    OPENARTIFACT_RECOVERY_JOURNAL_ENABLED: 'false',
    OPENARTIFACT_API_DOCS_ENABLED: 'false',
  };
}

/** Starts the server detached, logging to a file, and returns its pid. */
export function startServer(cfg: ServerConfig): number {
  const fd = openSync(cfg.logFile, 'a', 0o600);
  try {
    const child = spawn(cfg.binary, [], {
      env: serverEnv(cfg),
      detached: true,
      stdio: ['ignore', fd, fd],
    });
    child.unref();
    if (!child.pid) throw new Error('could not start the OpenArtifact server');
    return child.pid;
  } finally {
    closeSync(fd);
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function tailLog(file: string, lines = 30): string {
  try {
    return readFileSync(file, 'utf8').trimEnd().split('\n').slice(-lines).map(redact).join('\n');
  } catch {
    return '(no log)';
  }
}

/** Waits until /ready answers 200; fails fast if the process died. */
export async function waitReady(url: string, pid: number, logFile: string, timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (!isAlive(pid)) throw new Error(`the OpenArtifact server exited during startup:\n${tailLog(logFile)}`);
    try {
      const res = await fetch(`${url}/ready`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return;
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) throw new Error(`the OpenArtifact server was not ready after ${timeoutMs / 1000}s:\n${tailLog(logFile)}`);
    await sleep(100);
  }
}

/** SIGTERM and wait for the graceful flush; SIGKILL only after the deadline. Returns true when it exited by itself. */
export async function stopServer(pid: number, waitMs: number): Promise<boolean> {
  if (!isAlive(pid)) return true;
  process.kill(pid, 'SIGTERM');
  const deadline = Date.now() + waitMs;
  while (isAlive(pid)) {
    if (Date.now() > deadline) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // gone in the meantime
      }
      return false;
    }
    await sleep(250);
  }
  return true;
}
