// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHash } from 'node:crypto';
import { createWriteStream, existsSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { pipeline } from 'node:stream/promises';
import { run } from './exec.ts';
import { archiveName, findChecksum } from './sums.ts';

const RELEASES = 'https://github.com/openartifact/openartifact/releases/download';

async function fetchOk(url: string): Promise<Response> {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`GET ${url}: HTTP ${res.status}`);
  return res;
}

export interface Binaries {
  server: string;
  resetpw: string;
  sha256: string;
  cached: boolean;
}

/**
 * Downloads the release archive, verifies its sha256 against the release's
 * SHA256SUMS (or a pinned `expectedSha`), and extracts the server and the
 * resetpw tool. The release binary starts faster than pulling an image and
 * keeps the runtime token out of any container configuration.
 */
export async function installServer(opts: {
  version: string;
  dest: string;
  expectedSha?: string;
}): Promise<Binaries> {
  const file = archiveName(opts.version, process.arch);
  const server = path.join(opts.dest, 'openartifact');
  const resetpw = path.join(opts.dest, 'resetpw');
  const marker = path.join(opts.dest, '.sha256');
  await mkdir(opts.dest, { recursive: true });
  if (existsSync(server) && existsSync(resetpw) && existsSync(marker)) {
    return { server, resetpw, sha256: (await readFile(marker, 'utf8')).trim(), cached: true };
  }
  const base = `${RELEASES}/v${opts.version}`;
  const [sumsRes, archiveRes] = await Promise.all([fetchOk(`${base}/SHA256SUMS`), fetchOk(`${base}/${file}`)]);
  const expected = (opts.expectedSha ?? findChecksum(await sumsRes.text(), file))?.toLowerCase();
  if (!expected) throw new Error(`${file} is not listed in the SHA256SUMS of v${opts.version}`);
  const archive = path.join(opts.dest, file);
  const hash = createHash('sha256');
  const body = Readable.fromWeb(archiveRes.body as WebReadableStream<Uint8Array>);
  body.on('data', (chunk: Buffer) => hash.update(chunk));
  await pipeline(body, createWriteStream(archive));
  const actual = hash.digest('hex');
  if (actual !== expected) throw new Error(`sha256 mismatch for ${file}: expected ${expected}, got ${actual}`);
  await run('tar', ['-xzf', archive, '-C', opts.dest, 'openartifact', 'resetpw']);
  await chmod(server, 0o755);
  await chmod(resetpw, 0o755);
  await writeFile(`${marker}.tmp`, `${actual}\n`);
  await rename(`${marker}.tmp`, marker);
  await rm(archive, { force: true });
  return { server, resetpw, sha256: actual, cached: false };
}
