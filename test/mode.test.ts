// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveMode } from '../src/lib/mode.ts';

test('server-url selects connect mode unless ephemeral is explicit', () => {
  assert.equal(resolveMode('', 'https://oa.example.com'), 'connect');
  assert.equal(resolveMode('', ''), 'ephemeral');
  assert.equal(resolveMode('ephemeral', 'https://oa.example.com'), 'ephemeral');
  assert.equal(resolveMode(' Connect ', 'https://oa.example.com'), 'connect');
});

test('connect mode without a server-url and unknown modes are errors', () => {
  assert.throws(() => resolveMode('connect', ''), /server-url is required/);
  assert.throws(() => resolveMode('proxy', ''), /expected connect or ephemeral/);
});
