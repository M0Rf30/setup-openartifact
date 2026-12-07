// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import * as core from '@actions/core';
import { rm } from 'node:fs/promises';
import { runStatus } from '../lib/exec.ts';
import { loadConnectState } from './state.ts';

/** Removes what the main step wrote: client logins, generated config files. Failures warn; they never fail the job. */
export async function postConnect(): Promise<void> {
  const state = loadConnectState();
  if (!state) return;

  for (const c of [...state.undo].reverse()) {
    try {
      const r = await runStatus(c.cmd, c.args, { env: process.env });
      if (r.code !== 0) core.warning(`${c.cmd} ${c.args.slice(0, 2).join(' ')} exited ${r.code}: ${r.stderr.trim().split('\n').pop() ?? ''}`);
    } catch (err) {
      core.warning(`${c.cmd}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  for (const file of state.files) await rm(file, { force: true });
  if (state.dir) await rm(state.dir, { recursive: true, force: true });
  core.info('setup-openartifact: client credentials removed');
}
