// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseAllDocuments } from 'yaml';

/** What the action needs to know about one Repository document. */
export interface RepoRef {
  name: string;
  format: string;
  repoType: string;
  isPublic: boolean;
}

export type Format = 'npm' | 'pypi' | 'go' | 'maven' | 'docker';

export const CLIENT_FORMATS: readonly Format[] = ['npm', 'pypi', 'go', 'maven', 'docker'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Reads the Repository documents of a declarative manifest. The server
 * validates and applies the manifest; this only extracts the names the client
 * wiring needs, and rejects YAML that cannot be a manifest at all.
 */
export function parseRepositories(manifest: string): RepoRef[] {
  const docs = parseAllDocuments(manifest);
  const refs: RepoRef[] = [];
  for (const doc of docs) {
    if (doc.errors.length > 0) {
      throw new Error(`repositories: invalid YAML: ${doc.errors[0]?.message ?? 'parse error'}`);
    }
    const value: unknown = doc.toJS();
    if (value === null || value === undefined) continue; // empty document between separators
    if (!isRecord(value)) throw new Error('repositories: every YAML document must be a mapping');
    if (value['kind'] !== 'Repository') continue;
    const meta = isRecord(value['metadata']) ? value['metadata'] : {};
    const spec = isRecord(value['spec']) ? value['spec'] : {};
    const name = meta['name'];
    const format = spec['format'];
    if (typeof name !== 'string' || name === '') {
      throw new Error('repositories: a Repository has no metadata.name');
    }
    if (typeof format !== 'string') {
      throw new Error(`repositories: Repository/${name} has no spec.format`);
    }
    refs.push({
      name,
      format,
      repoType: typeof spec['repo_type'] === 'string' ? spec['repo_type'] : 'hosted',
      isPublic: spec['public'] === true,
    });
  }
  if (refs.length === 0) throw new Error('repositories: the manifest declares no Repository');
  return refs;
}

/**
 * Picks the repository each client is pointed at: an explicit override, else
 * the first proxy or group repository of that format (group before proxy is
 * not assumed; manifest order decides).
 */
export function pickRepos(
  refs: readonly RepoRef[],
  overrides: Partial<Record<Format, string>> = {},
): Partial<Record<Format, RepoRef>> {
  const picked: Partial<Record<Format, RepoRef>> = {};
  for (const format of CLIENT_FORMATS) {
    const wanted = overrides[format];
    if (wanted) {
      const ref = refs.find((r) => r.name === wanted && r.format === format);
      if (!ref) throw new Error(`${format}-repository: ${wanted} is not a ${format} repository of the manifest`);
      picked[format] = ref;
      continue;
    }
    const ref = refs.find((r) => r.format === format && (r.repoType === 'proxy' || r.repoType === 'group'));
    if (ref) picked[format] = ref;
  }
  return picked;
}
