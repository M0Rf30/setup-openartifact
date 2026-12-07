// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import * as core from '@actions/core';
import type { Command } from '../lib/clientconfig.ts';

/** What the post step of connect mode undoes. Paths and commands, never a credential. */
export interface ConnectState {
  /** Private directory created for generated files. */
  dir?: string;
  /** Files written outside `dir`. */
  files: string[];
  undo: Command[];
}

export function saveConnectState(state: ConnectState): void {
  core.saveState('connect', JSON.stringify(state));
}

export function loadConnectState(): ConnectState | undefined {
  const raw = core.getState('connect');
  return raw ? (JSON.parse(raw) as ConnectState) : undefined;
}
