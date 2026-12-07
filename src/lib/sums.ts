// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

/** Finds the sha256 of `file` in a `sha256sum`-style SHA256SUMS listing. */
export function findChecksum(sums: string, file: string): string | undefined {
  for (const line of sums.split('\n')) {
    const m = /^([0-9a-f]{64})\s+\*?(\S+)\s*$/i.exec(line);
    if (m?.[2] === file) return m[1]?.toLowerCase();
  }
  return undefined;
}

/** Name of the server archive of a release for a Node `process.arch`. */
export function archiveName(version: string, nodeArch: string): string {
  const arch = nodeArch === 'x64' ? 'amd64' : nodeArch === 'arm64' ? 'arm64' : undefined;
  if (!arch) throw new Error(`unsupported architecture ${nodeArch}: OpenArtifact releases cover amd64 and arm64`);
  return `openartifact_${version}_linux_${arch}.tar.gz`;
}
