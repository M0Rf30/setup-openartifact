// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

export type Mode = 'connect' | 'ephemeral';

/**
 * connect: log in to a running OpenArtifact (the default when `server-url` is
 * set). ephemeral: start a server inside the job as a dependency cache.
 */
export function resolveMode(mode: string, serverUrl: string): Mode {
  const m = mode.trim().toLowerCase();
  if (m === '') return serverUrl.trim() ? 'connect' : 'ephemeral';
  if (m === 'ephemeral') return 'ephemeral';
  if (m === 'connect') {
    if (!serverUrl.trim()) throw new Error('input server-url is required for mode: connect');
    return 'connect';
  }
  throw new Error(`input mode: expected connect or ephemeral, got "${mode}"`);
}
