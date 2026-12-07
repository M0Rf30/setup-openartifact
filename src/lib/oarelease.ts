// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import * as core from '@actions/core';
import * as tc from '@actions/tool-cache';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { findChecksum } from './sums.ts';

const RELEASES = 'https://github.com/openartifact/openartifact/releases';

export interface OaAsset {
  file: string;
  /** Name of the executable inside the archive. */
  binary: string;
  zip: boolean;
}

/**
 * Release asset of the `oa` CLI for a Node platform and architecture:
 * oa_<version>_<os>_<arch>.tar.gz, a .zip on Windows.
 */
export function oaAsset(version: string, platform: string, nodeArch: string): OaAsset {
  const os = platform === 'linux' ? 'linux' : platform === 'darwin' ? 'darwin' : platform === 'win32' ? 'windows' : undefined;
  if (!os) throw new Error(`unsupported platform ${platform}: OpenArtifact releases cover linux, macOS and windows`);
  const arch = nodeArch === 'x64' ? 'amd64' : nodeArch === 'arm64' ? 'arm64' : undefined;
  if (!arch) throw new Error(`unsupported architecture ${nodeArch}: OpenArtifact releases cover amd64 and arm64`);
  const zip = os === 'windows';
  return { file: `oa_${version}_${os}_${arch}.${zip ? 'zip' : 'tar.gz'}`, binary: zip ? 'oa.exe' : 'oa', zip };
}

/** The version of a `.../releases/tag/v0.27.0` URL or path. */
export function versionFromTagLocation(location: string): string | undefined {
  return /\/releases\/tag\/v(\d+\.\d+\.\d+)$/.exec(location.replace(/[?#].*$/, ''))?.[1];
}

/** Resolves `latest` through the redirect of /releases/latest (no API rate limit, no token). */
export async function latestVersion(): Promise<string> {
  const res = await fetch(`${RELEASES}/latest`, { redirect: 'manual' });
  const location = res.headers.get('location') ?? '';
  const version = versionFromTagLocation(location);
  if (!version) throw new Error(`cannot resolve the latest OpenArtifact release: HTTP ${res.status}, location "${location}"`);
  return version;
}

async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

export interface InstalledOa {
  version: string;
  /** Absolute path of the executable. */
  path: string;
  sha256: string;
  cached: boolean;
}

/**
 * Installs the `oa` CLI of a release into the runner tool cache and puts it on
 * PATH. The archive is verified against the release's SHA256SUMS (or a pinned
 * `expectedSha`) before it is extracted.
 */
export async function installOa(opts: { version: string; expectedSha?: string }): Promise<InstalledOa> {
  const version = opts.version === 'latest' ? await latestVersion() : opts.version;
  const asset = oaAsset(version, process.platform, process.arch);
  const cachedDir = tc.find('oa', version, process.arch);
  if (cachedDir) {
    const marker = path.join(cachedDir, '.sha256');
    const sha256 = await readFile(marker, 'utf8').then((s) => s.trim(), () => '');
    // The cached copy was verified when it was downloaded; a pin that disagrees with that digest must not pass.
    if (opts.expectedSha && sha256 !== opts.expectedSha.toLowerCase()) {
      throw new Error(`sha256 mismatch for the cached ${asset.file}: expected ${opts.expectedSha.toLowerCase()}, the cached archive had ${sha256 || 'no recorded digest'}`);
    }
    core.addPath(cachedDir);
    return { version, path: path.join(cachedDir, asset.binary), sha256, cached: true };
  }

  const base = `${RELEASES}/download/v${version}`;
  const sumsRes = await fetch(`${base}/SHA256SUMS`, { redirect: 'follow' });
  if (!sumsRes.ok) throw new Error(`GET ${base}/SHA256SUMS: HTTP ${sumsRes.status}`);
  const expected = (opts.expectedSha ?? findChecksum(await sumsRes.text(), asset.file))?.toLowerCase();
  if (!expected) throw new Error(`${asset.file} is not listed in the SHA256SUMS of v${version}`);

  const archive = await tc.downloadTool(`${base}/${asset.file}`);
  const actual = await sha256File(archive);
  if (actual !== expected) throw new Error(`sha256 mismatch for ${asset.file}: expected ${expected}, got ${actual}`);

  const extracted = asset.zip ? await tc.extractZip(archive) : await tc.extractTar(archive);
  await writeFile(path.join(extracted, '.sha256'), `${actual}\n`);
  const dir = await tc.cacheDir(extracted, 'oa', version, process.arch);
  core.addPath(dir);
  return { version, path: path.join(dir, asset.binary), sha256: actual, cached: false };
}
