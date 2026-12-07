// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseClients, type ClientSpec } from './clientconfig.ts';
import { normalizeServerUrl } from './oaapi.ts';
import { parseBool } from './inputs.ts';

export type AuthMethod = 'auto' | 'oidc' | 'token';
export type PromoteType = 'bundle' | 'copy' | 'move';
export type DryRunMode = 'first' | 'only' | 'off';

export interface BuildMeta {
  name: string;
  number: string;
  url: string;
  revision: string;
}

/** The bundle a job creates and/or promotes. */
export interface BundleRef {
  name: string;
  version: string;
}

export interface UploadOp {
  repository: string;
  files: string[];
  targetPath: string;
  flat: boolean;
  properties: Record<string, string>;
}

export interface BundleOp {
  name: string;
  version: string;
  description: string;
  pipeline: string;
  /** Artifacts of `repository` added by path besides those of this build. */
  repository: string;
  paths: string[];
  fromBuild: boolean;
  gpgKey: string;
}

export interface PromoteOp {
  type: PromoteType;
  /** type bundle */
  stage: string;
  notes: string;
  /** type bundle: the repository to promote into when the stage fixes none; copy and move: the target repository */
  target: string;
  /** copy and move */
  source: string;
  packages: string[];
  sha256: string;
  path: string;
  force: boolean;
  dryRun: DryRunMode;
}

export interface CheckOp {
  repository: string;
  lockfiles: string[];
  noDev: boolean;
  fetch: boolean;
  vulnerabilities: boolean;
  failOnVulnerable: boolean;
  failOnUnknown: boolean;
  /** Fail the step when oa check exits non-zero. */
  fail: boolean;
}

export interface ConnectInputs {
  serverUrl: string;
  oaVersion: string;
  oaSha256: string;
  authMethod: AuthMethod;
  audience: string;
  policy: string;
  token: string;
  username: string;
  clients: ClientSpec[];
  build: BuildMeta;
  upload?: UploadOp;
  bundle?: BundleOp;
  bundleRef?: BundleRef;
  promote?: PromoteOp;
  check?: CheckOp;
  resultFile: string;
}

/** A list separated by newlines (and, unless `lines` is set, commas). Globs may contain commas only when one entry per line is used. */
export function parseList(value: string, lines = false): string[] {
  return value
    .split(lines ? /\r?\n/ : /[\r\n,]+/)
    .map((s) => s.trim())
    .filter((s) => s !== '' && !s.startsWith('#'));
}

function oneOf<T extends string>(name: string, value: string, allowed: readonly T[], fallback: T): T {
  const v = value.trim().toLowerCase();
  if (v === '') return fallback;
  if ((allowed as readonly string[]).includes(v)) return v as T;
  throw new Error(`input ${name}: expected ${allowed.join(', ')}, got "${value}"`);
}

/** `key=value` per line (values may contain commas). */
export function parseProperties(value: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of parseList(value, true)) {
    const i = line.indexOf('=');
    if (i <= 0) throw new Error(`input upload-properties: "${line}" is not key=value`);
    out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

export function buildMeta(get: (name: string) => string, env: Readonly<Record<string, string | undefined>>): BuildMeta {
  const repo = env['GITHUB_REPOSITORY'] ?? '';
  const ghUrl = env['GITHUB_SERVER_URL'] ?? 'https://github.com';
  const runUrl = repo && env['GITHUB_RUN_ID'] ? `${ghUrl}/${repo}/actions/runs/${env['GITHUB_RUN_ID']}` : '';
  return {
    name: get('build-name') || repo,
    number: get('build-number') || env['GITHUB_RUN_NUMBER'] || '',
    url: get('build-url') || runUrl,
    revision: get('vcs-revision') || env['GITHUB_SHA'] || '',
  };
}

/** Reads and validates the inputs of connect mode. `get` returns the trimmed input or ''. */
export function parseConnectInputs(get: (name: string) => string, env: Readonly<Record<string, string | undefined>>): ConnectInputs {
  const serverUrl = normalizeServerUrl(get('server-url'));
  const oaVersion = get('oa-version').replace(/^v/, '') || 'latest';
  if (oaVersion !== 'latest' && !/^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/.test(oaVersion)) {
    throw new Error(`input oa-version: "${oaVersion}" is neither "latest" nor a release version`);
  }
  const authMethod = oneOf('auth-method', get('auth-method'), ['auto', 'oidc', 'token'], 'auto');
  const token = get('token');
  if (authMethod === 'token' && !token) throw new Error('input token is required with auth-method: token');

  const build = buildMeta(get, env);
  const repoName = (env['GITHUB_REPOSITORY'] ?? '').split('/').pop() ?? '';
  const inputs: ConnectInputs = {
    serverUrl,
    oaVersion,
    oaSha256: get('oa-sha256').toLowerCase(),
    authMethod,
    audience: get('audience') || serverUrl,
    policy: get('policy'),
    token,
    username: 'openartifact',
    clients: parseClients(get('clients'), get('repository')),
    build,
    resultFile: get('result-file'),
  };

  if (parseBool('upload', get('upload'))) {
    const files = parseList(get('upload-files'));
    if (!get('upload-repository')) throw new Error('input upload-repository is required with upload: true');
    if (files.length === 0) throw new Error('input upload-files is required with upload: true');
    inputs.upload = {
      repository: get('upload-repository'),
      files,
      targetPath: get('upload-target-path'),
      flat: parseBool('upload-flat', get('upload-flat')),
      properties: parseProperties(get('upload-properties')),
    };
  }

  const wantBundle = parseBool('bundle', get('bundle'));
  const promoteType = oneOf('promote-type', get('promote-type'), ['bundle', 'copy', 'move'], 'bundle');
  const wantPromote = parseBool('promote', get('promote'));
  const bundleName = get('bundle-name') || repoName;
  const bundleVersion = get('bundle-version') || (env['GITHUB_REF_TYPE'] === 'tag' ? (env['GITHUB_REF_NAME'] ?? '') : '');
  if (wantBundle || (wantPromote && promoteType === 'bundle')) {
    if (!bundleName) throw new Error('input bundle-name is required (GITHUB_REPOSITORY is not set)');
    if (!bundleVersion) throw new Error('input bundle-version is required (the job does not run on a tag)');
  }
  if (wantBundle || (wantPromote && promoteType === 'bundle')) inputs.bundleRef = { name: bundleName, version: bundleVersion };
  if (wantBundle) {
    const paths = parseList(get('bundle-paths'));
    const repository = get('bundle-repository') || get('upload-repository');
    const fromBuild = parseBool('bundle-from-build', get('bundle-from-build') || 'true');
    if (!(fromBuild && build.name && build.number) && paths.length === 0) {
      throw new Error('bundle needs build-name and build-number (bundle-from-build) or bundle-paths to know what to add');
    }
    if (paths.length > 0 && !repository) throw new Error('input bundle-repository (or upload-repository) is required with bundle-paths');
    inputs.bundle = {
      name: bundleName,
      version: bundleVersion,
      description: get('bundle-description'),
      pipeline: get('bundle-pipeline'),
      repository,
      paths,
      fromBuild: fromBuild && build.name !== '' && build.number !== '',
      gpgKey: get('gpg-key'),
    };
  }

  if (wantPromote) {
    const op: PromoteOp = {
      type: promoteType,
      stage: get('promote-stage'),
      notes: get('promote-notes'),
      target: get('promote-target'),
      source: get('promote-source'),
      packages: parseList(get('promote-packages')),
      sha256: get('promote-sha256'),
      path: get('promote-path'),
      force: parseBool('promote-force', get('promote-force')),
      dryRun: oneOf('promote-dry-run', get('promote-dry-run'), ['first', 'only', 'off'], 'first'),
    };
    if (op.type === 'bundle') {
      if (!op.stage) throw new Error('input promote-stage is required to promote a bundle');
    } else {
      if (!op.source || !op.target) throw new Error(`input promote-source and promote-target are required for promote-type: ${op.type}`);
      if (op.packages.length === 0 && !op.sha256) throw new Error(`promote-type: ${op.type} needs promote-packages (package@version) or promote-sha256`);
      if (op.path && !op.sha256) throw new Error('input promote-path needs promote-sha256');
    }
    inputs.promote = op;
  }

  if (parseBool('check', get('check'))) {
    const lockfiles = parseList(get('check-lockfile'));
    if (!get('check-repository')) throw new Error('input check-repository is required with check: true');
    if (lockfiles.length === 0) throw new Error('input check-lockfile is required with check: true');
    const failOnVulnerable = parseBool('check-fail-on-vulnerable', get('check-fail-on-vulnerable'));
    inputs.check = {
      repository: get('check-repository'),
      lockfiles,
      noDev: parseBool('check-no-dev', get('check-no-dev')),
      fetch: parseBool('check-fetch', get('check-fetch')),
      vulnerabilities: failOnVulnerable || parseBool('check-vulnerabilities', get('check-vulnerabilities')),
      failOnVulnerable,
      failOnUnknown: parseBool('check-fail-on-unknown', get('check-fail-on-unknown')),
      fail: parseBool('check-fail', get('check-fail') || 'true'),
    };
  }
  return inputs;
}
