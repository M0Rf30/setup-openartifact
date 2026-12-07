// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { waitUntilIdle, type IdleOptions } from '../src/lib/idle.ts';

function opts(io: () => number | undefined, extra: Partial<IdleOptions> = {}): IdleOptions {
  return { maxSec: 30, windowSec: 0.2, thresholdBytes: 1000, io, alive: () => true, pollMs: 20, ...extra };
}

test('an uploading server is waited for until its I/O stops', async () => {
  let bytes = 0;
  const start = Date.now();
  const result = await waitUntilIdle(
    opts(() => {
      // Busy for the first half second, quiet afterwards.
      if (Date.now() - start < 500) bytes += 100_000;
      return bytes;
    }),
  );
  assert.equal(result.reason, 'idle');
  assert.ok(Date.now() - start >= 500, 'returned while still uploading');
});

test('the wait is capped even if the server never goes quiet', async () => {
  let bytes = 0;
  const result = await waitUntilIdle(opts(() => (bytes += 100_000), { maxSec: 0.3 }));
  assert.equal(result.reason, 'cap');
});

test('a server that exited ends the wait', async () => {
  const result = await waitUntilIdle(opts(() => 0, { alive: () => false }));
  assert.equal(result.reason, 'exited');
});
