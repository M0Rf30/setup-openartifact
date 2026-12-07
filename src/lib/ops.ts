// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { BuildMeta, BundleOp, BundleRef, CheckOp, ConnectInputs, PromoteOp, UploadOp } from './connectinputs.ts';
import type { RunResult } from './exec.ts';
import { compareVersions } from './version.ts';

/** Runs `oa --format json <args>`; supplied by the caller (and faked in tests). */
export type OaRunner = (args: string[]) => Promise<RunResult>;

/** Oldest `oa` release that has each operation (the release that added its command or flag). */
export const MIN_OA_VERSION = { upload: '0.25.0', bundle: '0.25.0', promote: '0.25.0', transfer: '0.26.0', check: '0.25.0', vulnerabilities: '0.27.0' } as const;

/** Operations of the inputs whose command the installed `oa` is too old for. */
export function unsupportedOps(inputs: ConnectInputs, version: string): string[] {
  const needs: [string, string][] = [];
  if (inputs.upload) needs.push(['upload', MIN_OA_VERSION.upload]);
  if (inputs.bundle) needs.push(['bundle', MIN_OA_VERSION.bundle]);
  if (inputs.promote) needs.push([`promote (${inputs.promote.type})`, inputs.promote.type === 'bundle' ? MIN_OA_VERSION.promote : MIN_OA_VERSION.transfer]);
  if (inputs.check) needs.push(['check', MIN_OA_VERSION.check]);
  if (inputs.check?.vulnerabilities) needs.push(['check vulnerabilities', MIN_OA_VERSION.vulnerabilities]);
  return needs.filter(([, min]) => compareVersions(version, min) < 0).map(([op, min]) => `${op} needs oa ${min} or newer`);
}

export function checkArgs(op: CheckOp, lockfile: string): string[] {
  const args = ['check', op.repository, '--lockfile', lockfile];
  if (op.noDev) args.push('--no-dev');
  if (op.fetch) args.push('--fetch');
  if (op.failOnVulnerable) args.push('--fail-on-vulnerable');
  else if (op.vulnerabilities) args.push('--vulnerabilities');
  if (op.failOnUnknown) args.push('--fail-on-unknown');
  return args;
}

export function uploadArgs(op: UploadOp, build: BuildMeta): string[] {
  const args = ['upload', op.repository, ...op.files];
  if (op.targetPath) args.push('--target-path', op.targetPath);
  if (op.flat) args.push('--flat');
  for (const [k, v] of Object.entries(op.properties)) args.push('--property', `${k}=${v}`);
  if (build.name) args.push('--build-name', build.name);
  if (build.number) args.push('--build-number', build.number);
  if (build.url) args.push('--build-url', build.url);
  if (build.revision) args.push('--vcs-revision', build.revision);
  return args;
}

export function bundleCreateArgs(op: BundleOp): string[] {
  const args = ['bundle', 'create', op.name, op.version];
  if (op.description) args.push('--description', op.description);
  if (op.pipeline) args.push('--pipeline', op.pipeline);
  return args;
}

/** `oa bundle add` calls: the artifacts of the build, then the listed paths. */
export function bundleAddArgs(op: BundleOp, build: BuildMeta): string[][] {
  const calls: string[][] = [];
  if (op.fromBuild) {
    const args = ['bundle', 'add', op.name, op.version, '--from-build', `${build.name}/${build.number}`];
    if (op.repository) args.push('--repo', op.repository);
    calls.push(args);
  }
  if (op.paths.length > 0) {
    calls.push(['bundle', 'add', op.name, op.version, '--repo', op.repository, ...op.paths.flatMap((p) => ['--path', p])]);
  }
  return calls;
}

export function bundleSealArgs(op: BundleOp): string[] {
  const args = ['bundle', 'seal', op.name, op.version];
  if (op.gpgKey) args.push('--gpg-key', op.gpgKey);
  return args;
}

export function bundlePromoteArgs(op: PromoteOp, name: string, version: string): string[] {
  const args = ['promote', name, version, '--stage', op.stage];
  if (op.target) args.push('--target-repo', op.target);
  if (op.notes) args.push('--notes', op.notes);
  return args;
}

export function transferArgs(op: PromoteOp, dryRun: boolean): string[] {
  const args = [op.type === 'move' ? 'mv' : 'cp', op.source, op.target, ...op.packages];
  if (op.sha256) args.push('--sha256', op.sha256);
  if (op.path) args.push('--path', op.path);
  if (op.force) args.push('--force');
  if (dryRun) args.push('--dry-run');
  return args;
}

export interface UploadedFile {
  repo: string;
  path: string;
  sha256: string;
  size: number;
  url: string;
}

export interface CheckReport {
  repository: string;
  lockfile: string;
  kind?: string;
  summary: Record<string, number>;
  vulnerabilities?: string;
  vulnerable?: number;
  results?: { package: string; version: string; status: string; vulnerabilities?: { id: string; severity: string }[] }[];
}

export interface TransferReport {
  operation: string;
  source: string;
  target: string;
  dry_run: boolean;
  copied: number;
  existing: number;
  replaced: number;
  moved?: number;
}

export interface BundleReport {
  bundle: string;
  version: string;
  state: string;
  url?: string;
  current_stage?: string;
  added?: number;
  items?: unknown[];
  promoted?: { stage: string; target_repo: string; items: number; copied: number; existing: number; replaced: number };
}

export type CheckVerdict = 'passed' | 'failed' | 'skipped';

export interface OpsResult {
  check: CheckVerdict;
  reports: CheckReport[];
  uploaded: UploadedFile[];
  bundle?: BundleReport;
  transfers: TransferReport[];
  /** Set when the job must fail, after the summary is written. */
  failure?: string;
  /** Human readable account of what ran, in order. */
  log: string[];
}

function parseJson<T>(text: string): T | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    return undefined;
  }
}

function tail(text: string, lines = 6): string {
  return text.trim().split('\n').slice(-lines).join('\n');
}

function failure(what: string, r: RunResult): Error {
  return new Error(`oa ${what} failed (exit ${r.code}): ${tail(r.stderr) || tail(r.stdout)}`);
}

async function runJson<T extends object>(run: OaRunner, what: string, args: string[]): Promise<T> {
  const r = await run(args);
  const doc = parseJson<T & { error?: string }>(r.stdout);
  if (r.code !== 0) {
    if (doc?.error) throw new Error(`oa ${what} failed: ${doc.error}`);
    throw failure(what, r);
  }
  if (!doc) throw new Error(`oa ${what}: expected JSON on stdout, got "${tail(r.stdout, 2)}"`);
  return doc;
}

/**
 * Runs the enabled operations in a fixed order: check, upload, bundle, promote.
 * A step that fails stops the run; a failed check only stops it when the check
 * is allowed to fail the job. The summary data is returned either way, with the
 * error in `failure`.
 */
export async function runOps(inputs: ConnectInputs, run: OaRunner): Promise<OpsResult> {
  const res: OpsResult = { check: 'skipped', reports: [], uploaded: [], transfers: [], log: [] };
  try {
    if (inputs.check) await runCheck(inputs.check, run, res);
    if (res.failure) return res;
    if (inputs.upload) {
      const out = await runJson<{ uploaded: UploadedFile[] }>(run, 'upload', uploadArgs(inputs.upload, inputs.build));
      res.uploaded.push(...out.uploaded);
      res.log.push(`uploaded ${out.uploaded.length} file(s) to ${inputs.upload.repository}`);
    }
    if (inputs.bundle) res.bundle = await runBundle(inputs.bundle, inputs.build, run, res);
    if (inputs.promote) await runPromote(inputs.promote, inputs.bundleRef, run, res);
  } catch (err) {
    res.failure = err instanceof Error ? err.message : String(err);
  }
  return res;
}

async function runCheck(op: CheckOp, run: OaRunner, res: OpsResult): Promise<void> {
  res.check = 'passed';
  for (const lockfile of op.lockfiles) {
    const r = await run(checkArgs(op, lockfile));
    const report = parseJson<CheckReport>(r.stdout);
    if (!report) throw failure(`check ${lockfile}`, r);
    res.reports.push(report);
    const s = report.summary;
    res.log.push(
      `check ${lockfile}: ${s['available'] ?? 0} available, ${s['held'] ?? 0} held, ${s['not_found'] ?? 0} not found, ${s['unknown'] ?? 0} unknown` +
        (report.vulnerabilities ? `, vulnerabilities ${report.vulnerabilities}${report.vulnerable ? ` (${report.vulnerable} affected)` : ''}` : ''),
    );
    if (r.code !== 0) res.check = 'failed';
  }
  if (res.check === 'failed' && op.fail) res.failure = `oa check: the lockfile has dependencies the repository ${op.repository} does not serve (see the summary); set check-fail: false to only warn`;
}

async function runBundle(op: BundleOp, build: BuildMeta, run: OaRunner, res: OpsResult): Promise<BundleReport> {
  // A re-run of the job finds its bundle: a draft is completed, a sealed one is kept.
  const existing = await run(['bundle', 'show', op.name, op.version]);
  const found = existing.code === 0 ? parseJson<BundleReport>(existing.stdout) : undefined;
  if (found && found.state !== 'draft') {
    res.log.push(`bundle ${op.name} ${op.version} already ${found.state}; left as is`);
    return found;
  }
  if (!found) await runJson<BundleReport>(run, 'bundle create', bundleCreateArgs(op));
  for (const args of bundleAddArgs(op, build)) await runJson<BundleReport>(run, 'bundle add', args);
  const sealed = await runJson<BundleReport>(run, 'bundle seal', bundleSealArgs(op));
  res.log.push(`bundle ${op.name} ${op.version} sealed`);
  return sealed;
}

async function runPromote(op: PromoteOp, bundle: BundleRef | undefined, run: OaRunner, res: OpsResult): Promise<void> {
  if (op.type !== 'bundle') {
    if (op.dryRun !== 'off') {
      const dry = await runJson<TransferReport>(run, `${op.type} --dry-run`, transferArgs(op, true));
      res.transfers.push(dry);
      res.log.push(`${op.type} dry run ${op.source} -> ${op.target}: ${dry.copied} to copy, ${dry.existing} existing, ${dry.replaced} to replace`);
      if (op.dryRun === 'only') return;
    }
    const done = await runJson<TransferReport>(run, op.type, transferArgs(op, false));
    res.transfers.push(done);
    res.log.push(`${op.type} ${op.source} -> ${op.target}: ${done.copied} copied, ${done.existing} existing, ${done.replaced} replaced${done.moved ? `, ${done.moved} moved` : ''}`);
    return;
  }

  if (!bundle) throw new Error('promote: no bundle name and version');
  const { name, version } = bundle;
  const shown = await runJson<BundleReport>(run, 'bundle show', ['bundle', 'show', name, version]);
  if (shown.state === 'draft') throw new Error(`bundle ${name} ${version} is a draft: seal it first (bundle: true) before promoting`);
  if (shown.current_stage === op.stage) {
    // A re-run of a job that promoted already.
    res.bundle = shown;
    res.log.push(`bundle ${name} ${version} is already at stage ${op.stage}; nothing to promote`);
    return;
  }
  res.log.push(`promote dry run: bundle ${name} ${version} is ${shown.state} with ${shown.items?.length ?? 0} item(s), stage ${op.stage}`);
  if (op.dryRun === 'only') return;
  const out = await runJson<BundleReport>(run, 'promote', bundlePromoteArgs(op, name, version));
  res.bundle = out;
  res.log.push(`promoted ${name} ${version} to ${op.stage}${out.promoted ? `: ${out.promoted.copied} copied, ${out.promoted.existing} existing, ${out.promoted.replaced} replaced` : ''}`);
}
