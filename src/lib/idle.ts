// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { readFileSync } from 'node:fs';
import { sleep } from './exec.ts';

export interface IdleOptions {
  /** Longest total wait. */
  maxSec: number;
  /** A window with less I/O than the threshold counts as idle. */
  windowSec: number;
  thresholdBytes: number;
  /** Bytes the process has read and written so far (sockets included). */
  io: () => number | undefined;
  alive: () => boolean;
  pollMs: number;
  /** Called every windowSec/6 with the elapsed seconds and the I/O of that interval. */
  onSample?: (elapsedSec: number, ioBytes: number) => void;
}

export interface IdleResult {
  waitedSec: number;
  reason: 'idle' | 'cap' | 'exited';
}

/** rchar+wchar of a process: every read and write syscall, sockets included. */
export function processIo(pid: number): number | undefined {
  try {
    const text = readFileSync(`/proc/${pid}/io`, 'utf8');
    const num = (name: string): number => Number(new RegExp(`^${name}: (\\d+)$`, 'm').exec(text)?.[1] ?? NaN);
    const total = num('rchar') + num('wchar');
    return Number.isFinite(total) ? total : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Waits for the server to finish the uploads of publish-mode immediate. The
 * server exposes no queue length, so the wait ends once a whole window passes with
 * almost no I/O: an uploading server moves the bodies of two requests per blob.
 * The one signal that is not a heuristic is the server exiting.
 */
export async function waitUntilIdle(o: IdleOptions): Promise<IdleResult> {
  const start = Date.now();
  let windowStart = start;
  let windowIo = o.io();
  let sampleAt = start;
  let sampleIo = windowIo;
  for (;;) {
    await sleep(o.pollMs);
    const now = Date.now();
    const elapsed = (now - start) / 1000;
    const waitedSec = Math.round(elapsed);
    if (!o.alive()) return { waitedSec, reason: 'exited' };
    if (elapsed >= o.maxSec) return { waitedSec, reason: 'cap' };
    const io = o.io();
    if (io === undefined || windowIo === undefined || sampleIo === undefined) return { waitedSec, reason: 'idle' };
    if (o.onSample && now - sampleAt >= (o.windowSec * 1000) / 6) {
      o.onSample(waitedSec, io - sampleIo);
      sampleAt = now;
      sampleIo = io;
    }
    if (now - windowStart >= o.windowSec * 1000) {
      if (io - windowIo < o.thresholdBytes) return { waitedSec, reason: 'idle' };
      windowStart = now;
      windowIo = io;
    }
  }
}
