// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import * as cache from '@actions/cache';
import path from 'node:path';

/** Cache keys of the database snapshot. */
export interface SnapshotKeys {
  /** Unique per run (cache entries are immutable), so a publisher can always save. */
  save: string;
  /** Prefixes tried in order: this ref, then the default branch. The newest entry of a prefix wins. */
  restore: string[];
}

const clean = (s: string): string => s.replace(/[,\s]/g, '_');

/**
 * `<prefix>-<os>-v<server>-pg<major>-<ref>-`: the server version is part of the
 * key because migrations only run forward, and the PostgreSQL major because a
 * custom-format dump restores only into the same major.
 */
export function snapshotKeys(opts: {
  prefix: string;
  os: string;
  version: string;
  pgMajor: number;
  ref: string;
  defaultBranch: string;
  runId: string;
  runAttempt: string;
}): SnapshotKeys {
  const stem = `${clean(opts.prefix)}-${clean(opts.os)}-v${clean(opts.version)}-pg${opts.pgMajor}`;
  const refKey = (ref: string) => `${stem}-${clean(ref)}-`;
  const restore = [refKey(opts.ref)];
  const main = refKey(`refs/heads/${opts.defaultBranch}`);
  if (!restore.includes(main)) restore.push(main);
  return { save: `${refKey(opts.ref)}${clean(opts.runId)}-${clean(opts.runAttempt)}`, restore };
}

/**
 * Fixed location: actions/cache folds the path list into the cache version, so
 * a per-job random directory would never match across jobs.
 */
export function snapshotFile(runnerTemp: string): string {
  return path.join(runnerTemp, 'setup-openartifact-snapshot', 'db.pgc');
}

export async function restoreSnapshot(file: string, keys: SnapshotKeys): Promise<string | undefined> {
  const [primary, ...rest] = [keys.save, ...keys.restore];
  if (!primary) return undefined;
  return cache.restoreCache([file], primary, rest);
}

export async function saveSnapshot(file: string, key: string): Promise<boolean> {
  try {
    await cache.saveCache([file], key);
    return true;
  } catch (err) {
    if (err instanceof cache.ReserveCacheError) return false;
    throw err;
  }
}
