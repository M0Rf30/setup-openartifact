// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import * as core from '@actions/core';
import { DEFAULT_REPOSITORIES, DEFAULT_VERSION } from './defaults.ts';
import type { Format } from './manifest.ts';

export interface Inputs {
  version: string;
  sha256: string;
  publish: boolean;
  publishMode: 'on-close' | 'immediate';
  publishGraceSec: number;
  failOnUnpublished: boolean;
  concurrentJobs: string;
  concurrentPublishers: string;
  storageOptions: Record<string, string>;
  repositories: string;
  repoOverrides: Partial<Record<Format, string>>;
  snapshot: boolean;
  snapshotPrefix: string;
  defaultBranch: string;
  configureClients: boolean;
  maven: boolean;
  host: string;
  port: number;
  shutdownTimeoutSec: number;
}

export function parseBool(name: string, value: string): boolean {
  const v = value.trim().toLowerCase();
  if (v === 'true') return true;
  if (v === 'false' || v === '') return false;
  throw new Error(`input ${name}: expected true or false, got "${value}"`);
}

export function parseIntInput(name: string, value: string, min: number, max: number): number {
  if (!/^\d+$/.test(value.trim())) throw new Error(`input ${name}: expected a whole number, got "${value}"`);
  const n = Number(value);
  if (n < min || n > max) throw new Error(`input ${name}: must be between ${min} and ${max}`);
  return n;
}

/** `key=value,key=value` into a record (the same syntax as STORAGE_OPTIONS). */
export function parseOptions(name: string, value: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of value.split(',').map((s) => s.trim()).filter(Boolean)) {
    const i = part.indexOf('=');
    if (i <= 0) throw new Error(`input ${name}: "${part}" is not key=value`);
    out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

export function readInputs(): Inputs {
  const str = (name: string) => core.getInput(name).trim();
  const publishMode = str('publish-mode') || 'on-close';
  if (publishMode !== 'on-close' && publishMode !== 'immediate') {
    throw new Error(`input publish-mode: expected on-close or immediate, got "${publishMode}"`);
  }
  const version = str('version').replace(/^v/, '') || DEFAULT_VERSION;
  if (!/^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/.test(version)) throw new Error(`input version: "${version}" is not a release version`);
  const overrides: Partial<Record<Format, string>> = {};
  for (const f of ['npm', 'pypi', 'go', 'maven', 'docker'] as const) {
    const v = str(`${f}-repository`);
    if (v) overrides[f] = v;
  }
  return {
    version,
    sha256: str('sha256'),
    publish: parseBool('publish', str('publish')),
    publishMode,
    publishGraceSec: parseIntInput('publish-grace', str('publish-grace') || '0', 0, 3600),
    failOnUnpublished: parseBool('fail-on-unpublished', str('fail-on-unpublished')),
    concurrentJobs: String(parseIntInput('concurrent-jobs', str('concurrent-jobs') || '1', 1, 1000)),
    concurrentPublishers: str('concurrent-publishers') ? String(parseIntInput('concurrent-publishers', str('concurrent-publishers'), 1, 1000)) : '',
    storageOptions: parseOptions('storage-options', str('storage-options')),
    repositories: core.getInput('repositories').trim() || DEFAULT_REPOSITORIES,
    repoOverrides: overrides,
    snapshot: parseBool('snapshot', str('snapshot') || 'true'),
    snapshotPrefix: str('snapshot-prefix') || 'setup-openartifact-db',
    defaultBranch: str('default-branch') || 'main',
    configureClients: parseBool('configure-clients', str('configure-clients') || 'true'),
    maven: parseBool('maven', str('maven')),
    host: str('host') || '127.0.0.1',
    port: parseIntInput('port', str('port') || '8080', 1, 65535),
    shutdownTimeoutSec: parseIntInput('shutdown-timeout', str('shutdown-timeout') || '150', 5, 3600),
  };
}
