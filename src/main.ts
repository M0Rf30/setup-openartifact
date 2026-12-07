// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import * as core from '@actions/core';
import { runConnect } from './connect/main.ts';
import { runEphemeral } from './ephemeral/main.ts';
import { resolveMode } from './lib/mode.ts';

async function main(): Promise<void> {
  const serverUrl = core.getInput('server-url');
  const mode = resolveMode(core.getInput('mode'), serverUrl);
  // The post step runs whichever mode the main step chose.
  core.saveState('mode', mode);
  if (mode === 'connect') {
    await runConnect();
    return;
  }
  if (serverUrl.trim()) core.warning('server-url is ignored in mode: ephemeral');
  await runEphemeral();
}

main().catch((err: unknown) => {
  core.setFailed(err instanceof Error ? err.message : String(err));
});
