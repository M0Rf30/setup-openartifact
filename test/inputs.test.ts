// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseBool, parseIntInput, parseOptions } from '../src/lib/inputs.ts';

test('booleans are strict', () => {
  assert.equal(parseBool('x', 'true'), true);
  assert.equal(parseBool('x', 'FALSE'), false);
  assert.equal(parseBool('x', ''), false);
  assert.throws(() => parseBool('publish', 'yes'), /expected true or false/);
});

test('numbers are bounded', () => {
  assert.equal(parseIntInput('x', '30', 1, 1000), 30);
  assert.throws(() => parseIntInput('concurrent-jobs', '0', 1, 1000), /between 1 and 1000/);
  assert.throws(() => parseIntInput('x', '1e3', 1, 1000), /whole number/);
});

test('storage options use the STORAGE_OPTIONS syntax', () => {
  assert.deepEqual(parseOptions('o', 'prefix=a, maxBlobBytes=5'), { prefix: 'a', maxBlobBytes: '5' });
  assert.deepEqual(parseOptions('o', ''), {});
  assert.throws(() => parseOptions('o', 'novalue'), /not key=value/);
});
