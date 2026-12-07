// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { postConnect } from '../src/connect/post.ts';
import type { ConnectState } from '../src/connect/state.ts';

test('the post step runs the undo commands in reverse and deletes generated files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oa-post-'));
  const scratch = mkdtempSync(join(tmpdir(), 'oa-post-out-'));
  const outside = join(scratch, 'init.gradle');
  const order = join(scratch, 'order.txt');
  writeFileSync(join(dir, '.npmrc'), 'x');
  writeFileSync(outside, 'x');
  const append = (text: string) => ({
    cmd: process.execPath,
    args: ['-e', `require('node:fs').appendFileSync(${JSON.stringify(order)}, ${JSON.stringify(text)})`],
  });
  const state: ConnectState = {
    dir,
    files: [outside],
    // The failing command must warn and not stop the rest.
    undo: [append('first,'), { cmd: process.execPath, args: ['-e', 'process.exit(3)'] }, append('last,')],
  };
  process.env['STATE_connect'] = JSON.stringify(state);
  try {
    await postConnect();
  } finally {
    delete process.env['STATE_connect'];
  }
  assert.equal(existsSync(dir), false);
  assert.equal(existsSync(outside), false);
  assert.equal(readFileSync(order, 'utf8'), 'last,first,');
});
