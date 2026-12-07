// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

/** Seconds one blob takes to publish: create and finalize each use one of 150 write requests a minute. */
const SECONDS_PER_PUBLISH = 0.8;
/** The server's own final flush window (cmd/server/app_storage.go). */
const SERVER_FLUSH_WINDOW_SEC = 120;

/**
 * How long the immediate publisher still needs beyond the final flush: the new
 * blobs times the paced cost of one, minus what the job already used and the
 * flush window, capped by the publish-grace input.
 */
export function graceSeconds(opts: { puts: number; publishers: number; elapsedSec: number; maxSec: number }): number {
  const needed = opts.puts * SECONDS_PER_PUBLISH * opts.publishers * 1.1;
  const remaining = needed - opts.elapsedSec - SERVER_FLUSH_WINDOW_SEC;
  return Math.max(0, Math.min(opts.maxSec, Math.ceil(remaining)));
}
