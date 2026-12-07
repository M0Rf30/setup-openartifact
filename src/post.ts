// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import * as core from '@actions/core';
import { postConnect } from './connect/post.ts';
import { postEphemeral } from './ephemeral/post.ts';

async function post(): Promise<void> {
  if (core.getState('mode') === 'connect') await postConnect();
  else await postEphemeral();
}

post().catch((err: unknown) => {
  core.setFailed(err instanceof Error ? err.message : String(err));
});
