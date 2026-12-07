// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Format, RepoRef } from './manifest.ts';

/** Native client URLs of the picked repositories, from internal/clientsetup's URL shapes. */
export interface ClientUrls {
  /** Server origin without a trailing slash. */
  origin: string;
  npm?: string;
  pypi?: string;
  go?: string;
  maven?: string;
  /** host:port of the registry (docker serves /v2/ at the origin root). */
  dockerRegistry?: string;
  /** host:port/<repository>, the prefix of an image reference. */
  dockerPrefix?: string;
}

/**
 * clientsetup.BaseTemplate: docker is served at the origin root, isolated
 * formats (maven among ours) under /repos/<format>/<repo>, the rest under
 * /repos/<repo>. The npm registry URL, the PyPI simple index and the Go proxy
 * URL are that base plus the suffix their client expects.
 */
export function clientUrls(origin: string, repos: Partial<Record<Format, RepoRef>>): ClientUrls {
  const base = origin.replace(/\/+$/, '');
  const host = new URL(base).host;
  const enc = (name: string) => encodeURIComponent(name);
  const out: ClientUrls = { origin: base };
  if (repos.npm) out.npm = `${base}/repos/${enc(repos.npm.name)}/`;
  if (repos.pypi) out.pypi = `${base}/repos/${enc(repos.pypi.name)}/simple/`;
  if (repos.go) out.go = `${base}/repos/${enc(repos.go.name)}`;
  if (repos.maven) out.maven = `${base}/repos/maven/${enc(repos.maven.name)}/`;
  if (repos.docker) {
    out.dockerRegistry = host;
    out.dockerPrefix = `${host}/${repos.docker.name}`;
  }
  return out;
}

/** The environment variables that point the clients of a job at the server. */
export function clientEnv(urls: ClientUrls): Record<string, string> {
  const env: Record<string, string> = { OPENARTIFACT_URL: urls.origin };
  if (urls.npm) {
    env['NPM_CONFIG_REGISTRY'] = urls.npm;
    env['YARN_NPM_REGISTRY_SERVER'] = urls.npm;
  }
  if (urls.pypi) {
    env['PIP_INDEX_URL'] = urls.pypi;
    env['UV_DEFAULT_INDEX'] = urls.pypi;
  }
  if (urls.go) env['GOPROXY'] = urls.go;
  return env;
}

function xmlEscape(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** A ~/.m2/settings.xml that sends every Maven request through the proxy. */
export function mavenSettings(mirrorUrl: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!-- Written by setup-openartifact -->
<settings>
  <mirrors>
    <mirror>
      <id>openartifact</id>
      <name>OpenArtifact dependency proxy</name>
      <url>${xmlEscape(mirrorUrl)}</url>
      <mirrorOf>*</mirrorOf>
    </mirror>
  </mirrors>
</settings>
`;
}
