// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import * as core from '@actions/core';
import { chmod, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { planClient, type ClientContext, type ClientPlan } from '../lib/clientconfig.ts';
import { parseConnectInputs, type ConnectInputs } from '../lib/connectinputs.ts';
import { renderSummary } from '../lib/connectsummary.ts';
import { runStatus } from '../lib/exec.ts';
import { getRepository, isLoopback } from '../lib/oaapi.ts';
import { installOa } from '../lib/oarelease.ts';
import { exchangeIdToken } from '../lib/oidc.ts';
import { runOps, unsupportedOps, type OaRunner } from '../lib/ops.ts';
import { saveConnectState, type ConnectState } from './state.ts';

interface Auth {
  token: string;
  method: 'oidc' | 'token';
  expiresAt?: string;
}

async function oidcToken(inputs: ConnectInputs): Promise<Auth> {
  let idToken: string;
  try {
    idToken = await core.getIDToken(inputs.audience);
  } catch (err) {
    throw new Error(
      `cannot get a GitHub OIDC token: ${err instanceof Error ? err.message : String(err)}. ` +
        'The job needs "permissions: id-token: write"; forks and Dependabot runs do not get one.',
      { cause: err },
    );
  }
  core.setSecret(idToken);
  const ex = await exchangeIdToken({ server: inputs.serverUrl, idToken, policy: inputs.policy });
  return { token: ex.accessToken, method: 'oidc', ...(ex.expiresAt ? { expiresAt: ex.expiresAt } : {}) };
}

/** OIDC first; the static token when the exchange is not available (auto) or is not wanted (token). */
async function authenticate(inputs: ConnectInputs): Promise<Auth> {
  if (inputs.token) core.setSecret(inputs.token);
  if (inputs.authMethod === 'token') return { token: inputs.token, method: 'token' };
  try {
    return await oidcToken(inputs);
  } catch (err) {
    if (inputs.authMethod === 'auto' && inputs.token) {
      core.warning(`OIDC login failed, using the token input instead: ${err instanceof Error ? err.message : String(err)}`);
      return { token: inputs.token, method: 'token' };
    }
    throw err;
  }
}

async function runCommand(cmd: string, args: string[], input: string | undefined): Promise<void> {
  let r;
  try {
    r = await runStatus(cmd, args, { ...(input !== undefined ? { input } : {}), env: process.env });
  } catch (err) {
    throw new Error(`${cmd} is not available on this runner: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  if (r.code !== 0) throw new Error(`${cmd} ${args.slice(0, 2).join(' ')} failed (exit ${r.code}): ${r.stderr.trim().split('\n').slice(-6).join('\n')}`);
}

async function applyPlan(plan: ClientPlan, state: ConnectState): Promise<void> {
  for (const f of plan.files) {
    await mkdir(path.dirname(f.path), { recursive: true });
    await writeFile(f.path, f.content, { mode: f.mode });
    await chmod(f.path, f.mode);
    if (!state.dir || !f.path.startsWith(state.dir)) state.files.push(f.path);
  }
  for (const [k, v] of Object.entries(plan.env)) {
    core.exportVariable(k, v);
    process.env[k] = v;
  }
  // The undo is recorded before the command runs: a half-done login is cleaned up too.
  state.undo.push(...plan.undo);
  saveConnectState(state);
  for (const c of plan.commands) await runCommand(c.cmd, c.args, c.input);
  for (const w of plan.warnings) core.warning(w);
  for (const [k, v] of Object.entries(plan.outputs)) core.setOutput(k, v);
}

async function oaCliVersion(oaPath: string): Promise<string> {
  const r = await runStatus(oaPath, ['--format', 'json', 'version'], { env: process.env });
  try {
    const doc = JSON.parse(r.stdout) as { version?: string };
    if (doc.version) return doc.version.replace(/^v/, '');
  } catch {
    // fall through
  }
  throw new Error(`oa version: unexpected output "${r.stdout.trim().slice(0, 100)}"`);
}

export async function runConnect(): Promise<void> {
  const inputs = parseConnectInputs((n) => core.getInput(n).trim(), process.env);
  if (inputs.serverUrl.startsWith('http://') && !isLoopback(inputs.serverUrl)) {
    core.warning('server-url is plain http: the token and every package travel unencrypted.');
  }

  const oa = await installOa({ version: inputs.oaVersion, ...(inputs.oaSha256 ? { expectedSha: inputs.oaSha256 } : {}) });
  const oaVersion = await oaCliVersion(oa.path);
  core.info(`oa ${oaVersion} (${oa.cached ? 'tool cache' : `downloaded, sha256 ${oa.sha256}`})`);
  const tooOld = unsupportedOps(inputs, oaVersion);
  if (tooOld.length > 0) throw new Error(`the installed oa ${oaVersion} is too old: ${tooOld.join('; ')}. Raise oa-version.`);

  const auth = await authenticate(inputs);
  if (!auth.token) throw new Error('no credentials: set permissions id-token: write for OIDC, or the token input');
  core.setSecret(auth.token);
  core.info(`authenticated to ${inputs.serverUrl} with ${auth.method === 'oidc' ? 'a GitHub OIDC exchange' : 'the token input'}`);

  core.exportVariable('OA_SERVER', inputs.serverUrl);
  core.exportVariable('OA_TOKEN', auth.token);
  process.env['OA_SERVER'] = inputs.serverUrl;
  process.env['OA_TOKEN'] = auth.token;
  core.setOutput('server-url', inputs.serverUrl);
  core.setOutput('token', auth.token);
  core.setOutput('auth', auth.method);
  core.setOutput('oa-version', oaVersion);
  core.setOutput('oa-path', oa.path);

  const state: ConnectState = { files: [], undo: [] };
  const planned: ClientPlan[] = [];
  if (inputs.clients.length > 0) {
    const runnerTemp = process.env['RUNNER_TEMP'] ?? os.tmpdir();
    state.dir = await mkdtemp(path.join(runnerTemp, 'setup-openartifact-'));
    saveConnectState(state);
    const ctx: ClientContext = {
      origin: inputs.serverUrl,
      username: inputs.username,
      token: auth.token,
      dir: state.dir,
      home: os.homedir(),
      env: process.env,
    };
    for (const spec of inputs.clients) {
      const repo = await getRepository(inputs.serverUrl, auth.token, spec.repository);
      const plan = planClient(ctx, spec, repo);
      await applyPlan(plan, state);
      planned.push(plan);
      core.info(`${spec.client}: configured for ${repo.name} (${repo.format}, ${repo.repoType}) at ${plan.baseUrl}`);
      // Later clients see MAVEN_ARGS and the like as the earlier ones left them.
      ctx.env = process.env;
    }
  }

  const runner: OaRunner = (args) => runStatus(oa.path, ['--format', 'json', ...args], { env: process.env });
  const ops = inputs.check || inputs.upload || inputs.bundle || inputs.promote ? await runOps(inputs, runner) : undefined;
  if (ops) {
    for (const line of ops.log) core.info(line);
    core.setOutput('check-result', ops.check);
    core.setOutput('check-report', JSON.stringify(ops.reports));
    core.setOutput('uploaded', JSON.stringify(ops.uploaded));
    core.setOutput('uploaded-count', String(ops.uploaded.length));
    core.setOutput('bundle', ops.bundle ? `${ops.bundle.bundle}@${ops.bundle.version}` : '');
    core.setOutput('bundle-state', ops.bundle?.state ?? '');
    core.setOutput('bundle-stage', ops.bundle?.current_stage ?? '');
    if (inputs.resultFile) {
      await writeFile(inputs.resultFile, JSON.stringify({ check: ops.check, reports: ops.reports, uploaded: ops.uploaded, bundle: ops.bundle, transfers: ops.transfers }, null, 2));
    }
    if (ops.check === 'failed' && !ops.failure) core.warning('oa check found dependencies the repository does not serve (check-fail is false)');
  }

  await core.summary
    .addRaw(
      renderSummary({
        serverUrl: inputs.serverUrl,
        auth: auth.method,
        ...(auth.expiresAt ? { expiresAt: auth.expiresAt } : {}),
        oaVersion,
        clients: planned,
        ...(ops ? { ops } : {}),
      }),
      true,
    )
    .write();
  if (ops?.failure) core.setFailed(ops.failure);
}
