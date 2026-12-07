// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import * as core from '@actions/core';

/** Everything the post step needs. It holds paths and ids, never a credential. */
export interface State {
  root: string;
  version: string;
  pid: number;
  /** True once the server answered and the repositories were applied. */
  ready: boolean;
  origin: string;
  logFile: string;
  storagePath: string;
  publish: boolean;
  publishMode: string;
  publishGraceSec: number;
  /** Simultaneous publishers sharing the write budget. */
  publishers: number;
  /** Date.now() when the server became ready. */
  readyAt: number;
  failOnUnpublished: boolean;
  shutdownTimeoutSec: number;
  snapshotFile?: string;
  snapshotSaveKey?: string;
  snapshotRestored?: string;
  pg: { binDir: string; dataDir: string; port: number; user: string; database: string; passFile: string; major: number };
  timings: Record<string, number>;
}

export function saveState(state: State): void {
  core.saveState('oa', JSON.stringify(state));
}

export function loadState(): State | undefined {
  const raw = core.getState('oa');
  return raw ? (JSON.parse(raw) as State) : undefined;
}
