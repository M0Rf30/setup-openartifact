// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { run } from './exec.ts';

export interface PostgresInstance {
  binDir: string;
  major: number;
  dataDir: string;
  port: number;
  user: string;
  database: string;
  /** Owner-only libpq password file; the password itself never goes into an environment. */
  passFile: string;
  password: string;
}

/**
 * Finds the PostgreSQL server binaries of the runner. GitHub-hosted Ubuntu
 * images ship the Debian layout /usr/lib/postgresql/<major>/bin with the
 * service disabled; a private cluster is started from those binaries so the
 * action needs no sudo and no container.
 */
export function findPostgres(): { binDir: string; major: number } {
  const root = '/usr/lib/postgresql';
  if (existsSync(root)) {
    const majors = readdirSync(root)
      .filter((d) => /^\d+$/.test(d) && existsSync(path.join(root, d, 'bin', 'initdb')))
      .map(Number)
      .sort((a, b) => b - a);
    const major = majors[0];
    if (major !== undefined) return { binDir: path.join(root, String(major), 'bin'), major };
  }
  throw new Error(
    'PostgreSQL server binaries not found under /usr/lib/postgresql. Use an ubuntu runner image, or install postgresql (initdb, pg_ctl, pg_dump, pg_restore) first.',
  );
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

const bin = (pg: Pick<PostgresInstance, 'binDir'>, name: string) => path.join(pg.binDir, name);

/** Client environment: password through the pass file, not through PGPASSWORD. */
export function pgEnv(pg: PostgresInstance): NodeJS.ProcessEnv {
  return {
    PATH: process.env['PATH'] ?? '/usr/bin:/bin',
    PGPASSFILE: pg.passFile,
    PGSSLMODE: 'disable',
    LC_ALL: 'C.UTF-8',
  };
}

/** initdb + start a private, fsync-free cluster on 127.0.0.1 and create the database. */
export async function startPostgres(root: string): Promise<PostgresInstance> {
  const found = findPostgres();
  const port = await freePort();
  const pg: PostgresInstance = {
    ...found,
    dataDir: path.join(root, 'pgdata'),
    port,
    user: 'oa',
    database: 'artifact_repo',
    passFile: path.join(root, 'pgpass'),
    password: randomBytes(24).toString('base64url'),
  };
  const pwFile = path.join(root, 'pgpw');
  await writeFile(pwFile, `${pg.password}\n`, { mode: 0o600 });
  await writeFile(pg.passFile, `127.0.0.1:${port}:*:${pg.user}:${pg.password}\n`, { mode: 0o600 });
  await mkdir(pg.dataDir, { mode: 0o700 });
  const env = pgEnv(pg);
  await run(
    bin(pg, 'initdb'),
    ['-D', pg.dataDir, '-U', pg.user, `--pwfile=${pwFile}`, '--auth=scram-sha-256', '-E', 'UTF8', '--locale=C.UTF-8', '--no-sync'],
    { env },
  );
  // Throwaway data: durability only costs startup and write latency.
  const opts = [
    `-p ${port}`,
    '-c listen_addresses=127.0.0.1',
    `-c unix_socket_directories=${root}`,
    '-c fsync=off',
    '-c synchronous_commit=off',
    '-c full_page_writes=off',
    '-c max_connections=120',
    '-c shared_buffers=128MB',
  ].join(' ');
  await run(bin(pg, 'pg_ctl'), ['-D', pg.dataDir, '-o', opts, '-l', path.join(root, 'postgres.log'), '-w', '-t', '60', 'start'], { env });
  await run(bin(pg, 'createdb'), ['-h', '127.0.0.1', '-p', String(port), '-U', pg.user, pg.database], { env });
  return pg;
}

export async function restoreDump(pg: PostgresInstance, dumpFile: string): Promise<void> {
  await run(
    bin(pg, 'pg_restore'),
    ['-h', '127.0.0.1', '-p', String(pg.port), '-U', pg.user, '-d', pg.database, '--no-owner', '--no-privileges', '-j', '4', '--exit-on-error', dumpFile],
    { env: pgEnv(pg) },
  );
}

export async function dumpDatabase(pg: PostgresInstance, dumpFile: string): Promise<void> {
  // Compression is left to the cache's zstd.
  await run(
    bin(pg, 'pg_dump'),
    ['-h', '127.0.0.1', '-p', String(pg.port), '-U', pg.user, '-Fc', '-Z', '0', '--no-owner', '--no-privileges', '-f', dumpFile, pg.database],
    { env: pgEnv(pg) },
  );
}

export async function stopPostgres(pg: Pick<PostgresInstance, 'binDir' | 'dataDir'>): Promise<void> {
  await run(bin(pg, 'pg_ctl'), ['-D', pg.dataDir, '-m', 'fast', '-w', '-t', '30', 'stop'], {
    env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin' },
  });
}
