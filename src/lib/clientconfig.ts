// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import path from 'node:path';
import type { RepoInfo } from './oaapi.ts';

/**
 * Client setup of connect mode. The URL shapes and credential forms are those
 * of internal/clientsetup in the OpenArtifact repository (the snippets of the
 * web UI and of the MCP tool client_setup). The server renders them as prose
 * with <TOKEN> placeholders, not as data, so they are mirrored here; the e2e
 * workflow compares them with the server's own snippets.
 */

export const CLIENTS = ['npm', 'pip', 'twine', 'maven', 'gradle', 'go', 'docker', 'helm', 'cargo', 'nuget'] as const;
export type ClientName = (typeof CLIENTS)[number];

/** The repository format each client talks to. */
export const CLIENT_FORMAT: Record<ClientName, string> = {
  npm: 'npm',
  pip: 'pypi',
  twine: 'pypi',
  maven: 'maven',
  gradle: 'maven',
  go: 'go',
  docker: 'docker',
  helm: 'helm',
  cargo: 'cargo',
  nuget: 'nuget',
};

const ALIASES: Record<string, ClientName> = {
  yarn: 'npm',
  pnpm: 'npm',
  pypi: 'pip',
  uv: 'pip',
  mvn: 'maven',
  golang: 'go',
  oci: 'docker',
  podman: 'docker',
  dotnet: 'nuget',
};

export interface ClientSpec {
  client: ClientName;
  /** Repository the client uses; empty when only the `repository` input names it. */
  repository: string;
}

/** Formats served under /repos/<format>/<repo> (repotype.MountIsolated); the others under /repos/<repo>. */
const ISOLATED: Record<string, true> = { cran: true, gitlfs: true, ivy: true, maven: true, p2: true, pub: true, raw: true, sbt: true, swift: true };

/**
 * `clients` is a list separated by commas, spaces or newlines; an entry is a
 * client or `client=repository`. `repository` is one repository for every entry
 * without its own, or (any entry containing `=`) a `client=repository` map.
 */
export function parseClients(clients: string, repository: string): ClientSpec[] {
  const split = (s: string) => s.split(/[\s,]+/).filter(Boolean);
  const repoMap = new Map<ClientName, string>();
  let fallback = '';
  const resolve = (name: string, where: string): ClientName => {
    const key = name.toLowerCase();
    const client = (CLIENTS as readonly string[]).includes(key) ? (key as ClientName) : ALIASES[key];
    if (!client) throw new Error(`${where}: unknown client "${name}" (known: ${[...CLIENTS, ...Object.keys(ALIASES)].join(', ')})`);
    return client;
  };
  for (const entry of split(repository)) {
    const i = entry.indexOf('=');
    if (i < 0) {
      if (fallback && fallback !== entry) throw new Error('input repository: several repositories without a client; use client=repository');
      fallback = entry;
    } else {
      repoMap.set(resolve(entry.slice(0, i), 'input repository'), entry.slice(i + 1));
    }
  }

  const specs = new Map<ClientName, string>();
  for (const entry of split(clients)) {
    const i = entry.indexOf('=');
    const client = resolve(i < 0 ? entry : entry.slice(0, i), 'input clients');
    const repo = (i < 0 ? '' : entry.slice(i + 1)) || repoMap.get(client) || fallback;
    if (specs.has(client) && specs.get(client) !== repo) throw new Error(`input clients: ${client} is listed with two repositories`);
    specs.set(client, repo);
  }
  for (const [client, repo] of specs) {
    if (!repo) throw new Error(`input clients: ${client} needs a repository (${client}=<repository> or the repository input)`);
  }
  for (const client of repoMap.keys()) {
    if (!specs.has(client)) throw new Error(`input repository: ${client} is not listed in clients`);
  }
  return [...specs].map(([client, repository]) => ({ client, repository }));
}

/** clientsetup.BaseTemplate: docker is served at the origin root. */
export function repoBaseUrl(format: string, origin: string, repo: string): string {
  const esc = encodeURIComponent(repo);
  if (format === 'docker') return origin;
  if (ISOLATED[format]) return `${origin}/repos/${format}/${esc}`;
  return `${origin}/repos/${esc}`;
}

export interface FileWrite {
  path: string;
  content: string;
  mode: number;
}

export interface Command {
  cmd: string;
  args: string[];
  /** Written to stdin: how a credential reaches a command without touching its arguments. */
  input?: string;
}

export interface ClientContext {
  /** Server URL without a trailing slash. */
  origin: string;
  username: string;
  token: string;
  /** Private directory for generated files. */
  dir: string;
  home: string;
  env: Readonly<Record<string, string | undefined>>;
}

export interface ClientPlan {
  client: ClientName;
  repository: string;
  baseUrl: string;
  files: FileWrite[];
  env: Record<string, string>;
  commands: Command[];
  /** Undoes `commands` in the post step. */
  undo: Command[];
  warnings: string[];
  /** Action outputs worth exposing, keyed by output name. */
  outputs: Record<string, string>;
}

interface Build {
  c: ClientContext;
  repo: RepoInfo;
  base: string;
  plan: ClientPlan;
}

function withCredentials(url: string, username: string, token: string): string {
  const u = new URL(url);
  u.username = username;
  u.password = token;
  return u.toString();
}

function xml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function groovy(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

function quoteArg(file: string): string {
  return /\s/.test(file) ? `"${file}"` : file;
}

/** npm and its relatives: a user config that reads the token from OA_TOKEN, so no secret is written. */
function npm({ c, base, plan }: Build): void {
  const registry = `${base}/`;
  const scope = `//${base.replace(/^https?:\/\//, '')}/`;
  const file = path.join(c.dir, 'npmrc');
  plan.files.push({
    path: file,
    content: `# Written by setup-openartifact\nregistry=${registry}\n${scope}:_authToken=\${OA_TOKEN}\n`,
    mode: 0o600,
  });
  plan.env['NPM_CONFIG_USERCONFIG'] = file;
  plan.env['YARN_NPM_REGISTRY_SERVER'] = registry;
  plan.env['YARN_NPM_AUTH_TOKEN'] = c.token;
  plan.outputs['npm-registry'] = registry;
}

function pip({ c, base, plan }: Build): void {
  const index = withCredentials(`${base}/simple/`, c.username, c.token);
  plan.env['PIP_INDEX_URL'] = index;
  plan.env['UV_DEFAULT_INDEX'] = index;
  plan.outputs['pypi-index'] = `${base}/simple/`;
}

function twine({ c, base, plan }: Build): void {
  plan.env['TWINE_REPOSITORY_URL'] = `${base}/legacy/`;
  plan.env['TWINE_USERNAME'] = c.username;
  plan.env['TWINE_PASSWORD'] = c.token;
}

/**
 * Maven reads credentials from ${env.OA_TOKEN} in a settings file passed through
 * MAVEN_ARGS (Maven 3.9 and later). A proxy or group becomes the mirror of
 * everything; a hosted repository only gets its server entry, for `mvn deploy`.
 */
function maven({ c, repo, base, plan }: Build): void {
  const mirrorable = repo.repoType !== 'hosted';
  const server = (id: string) =>
    `    <server>\n      <id>${xml(id)}</id>\n      <username>${xml(c.username)}</username>\n      <password>\${env.OA_TOKEN}</password>\n    </server>\n`;
  const mirror = mirrorable
    ? `  <mirrors>\n    <mirror>\n      <id>openartifact</id>\n      <name>OpenArtifact ${xml(repo.name)}</name>\n      <url>${xml(`${base}/`)}</url>\n      <mirrorOf>*</mirrorOf>\n    </mirror>\n  </mirrors>\n`
    : '';
  const file = path.join(c.dir, 'maven-settings.xml');
  plan.files.push({
    path: file,
    content:
      `<?xml version="1.0" encoding="UTF-8"?>\n<!-- Written by setup-openartifact -->\n<settings>\n  <servers>\n${server('openartifact')}${repo.name === 'openartifact' ? '' : server(repo.name)}  </servers>\n${mirror}</settings>\n`,
    mode: 0o600,
  });
  const existing = c.env['MAVEN_ARGS']?.trim();
  plan.env['MAVEN_ARGS'] = `${existing ? `${existing} ` : ''}-s ${quoteArg(file)}`;
  plan.outputs['maven-settings'] = file;
  plan.outputs['maven-url'] = `${base}/`;
  if (!mirrorable) plan.warnings.push(`maven: ${repo.name} is hosted, so only its credentials are configured (deploy with -DaltDeploymentRepository=${repo.name}::default::${base}).`);
}

/**
 * An init script in the Gradle user home: it reads the token from OA_TOKEN too.
 * A proxy or group replaces every repository (plugins included); a hosted
 * repository is added next to the others and is the publishing target.
 */
function gradle({ c, repo, base, plan }: Build): void {
  const replace = repo.repoType !== 'hosted';
  const home = c.env['GRADLE_USER_HOME'] || path.join(c.home, '.gradle');
  const file = path.join(home, 'init.d', 'setup-openartifact.init.gradle');
  const content = `// Written by setup-openartifact; its post step removes it.
def oaUrl = ${groovy(`${base}/`)}
def oaReplace = ${replace}
def oaRepo = { RepositoryHandler repos ->
    repos.maven {
        name = 'openartifact'
        url = uri(oaUrl)
        allowInsecureProtocol = oaUrl.startsWith('http://')
        credentials {
            username = ${groovy(c.username)}
            password = System.getenv('OA_TOKEN')
        }
    }
}
gradle.ext.oaProjectRepos = true
gradle.settingsEvaluated { settings ->
    gradle.ext.oaProjectRepos = settings.dependencyResolutionManagement.repositoriesMode.get() != org.gradle.api.initialization.resolve.RepositoriesMode.FAIL_ON_PROJECT_REPOS
    if (oaReplace) {
        settings.pluginManagement.repositories { clear(); oaRepo(delegate) }
        settings.dependencyResolutionManagement.repositories { clear(); oaRepo(delegate) }
    }
}
allprojects {
    if (gradle.ext.oaProjectRepos) {
        buildscript.repositories { if (oaReplace) { clear() }; oaRepo(delegate) }
        repositories { if (oaReplace) { clear() }; oaRepo(delegate) }
    }
    plugins.withId('maven-publish') {
        publishing.repositories { oaRepo(delegate) }
    }
}
`;
  plan.files.push({ path: file, content, mode: 0o644 });
  plan.outputs['gradle-init-script'] = file;
}

function goClient({ c, repo, base, plan }: Build): void {
  // cmd/go refuses to send credentials to an http proxy ("refusing to pass credentials to insecure URL"), so the URL goes out bare.
  const plain = base.startsWith('http:');
  const url = plain ? base : withCredentials(base, c.username, c.token);
  if (plain) plan.warnings.push(`go: ${base} is plain http, which cmd/go will not send credentials to: only a repository that allows anonymous reads works. Serve the repository over https.`);
  if (repo.repoType === 'hosted') {
    // GoBuilder: a hosted repository serves private modules, so the checksum database cannot know them.
    plan.env['GOPROXY'] = `${url},direct`;
    plan.env['GONOSUMDB'] = '*';
  } else {
    // A proxy or group stands in for the public proxy: no direct fallback that would bypass it.
    plan.env['GOPROXY'] = url;
  }
  plan.outputs['goproxy'] = base;
}

function docker({ c, plan }: Build): void {
  const host = new URL(c.origin).host;
  plan.commands.push({ cmd: 'docker', args: ['login', host, '-u', c.username, '--password-stdin'], input: c.token });
  plan.undo.push({ cmd: 'docker', args: ['logout', host] });
  plan.outputs['docker-registry'] = host;
  plan.outputs['docker-prefix'] = `${host}/${plan.repository}`;
}

function helm({ c, repo, base, plan }: Build): void {
  plan.commands.push({
    cmd: 'helm',
    args: ['repo', 'add', repo.name, base, '--username', c.username, '--password-stdin', '--force-update'],
    input: c.token,
  });
  plan.undo.push({ cmd: 'helm', args: ['repo', 'remove', repo.name] });
}

/** Cargo reads a named registry from the environment: `cargo publish --registry <name>`, `registry = "<name>"` in a dependency. */
function cargo({ c, repo, base, plan }: Build): void {
  const name = repo.name.replace(/[^A-Za-z0-9_-]/g, '_');
  const key = name.toUpperCase().replace(/-/g, '_');
  plan.env[`CARGO_REGISTRIES_${key}_INDEX`] = `sparse+${base}/index/`;
  plan.env[`CARGO_REGISTRIES_${key}_TOKEN`] = `Bearer ${c.token}`;
  // A registry that wants a token (this one always does) needs a credential provider, or cargo stops before it reads the token.
  plan.env[`CARGO_REGISTRIES_${key}_CREDENTIAL_PROVIDER`] = 'cargo:token';
  plan.outputs['cargo-registry'] = name;
  if (repo.repoType !== 'hosted') {
    plan.warnings.push(
      `cargo: ${repo.name} is registered as "${name}". Cargo cannot replace crates.io through the environment: ` +
        `add [source.crates-io] replace-with to your cargo config to use it as a mirror.`,
    );
  }
}

/** The source is added with the dotnet CLI; the credential comes from NuGetPackageSourceCredentials_<source>. */
function nuget({ c, base, plan }: Build): void {
  const source = 'openartifact';
  const args = ['nuget', 'add', 'source', `${base}/v3/index.json`, '--name', source];
  if (base.startsWith('http://')) args.push('--allow-insecure-connections');
  plan.commands.push({ cmd: 'dotnet', args });
  plan.undo.push({ cmd: 'dotnet', args: ['nuget', 'remove', 'source', source] });
  plan.env[`NuGetPackageSourceCredentials_${source}`] = `Username=${c.username};Password=${c.token};ValidAuthenticationTypes=basic`;
  plan.outputs['nuget-source'] = source;
}

const BUILDERS: Record<ClientName, (b: Build) => void> = {
  npm,
  pip,
  twine,
  maven,
  gradle,
  go: goClient,
  docker,
  helm,
  cargo,
  nuget,
};

/** Everything a client needs: files, environment, commands and how to undo them. Pure; the caller applies it. */
export function planClient(c: ClientContext, spec: ClientSpec, repo: RepoInfo): ClientPlan {
  const wanted = CLIENT_FORMAT[spec.client];
  if (repo.format !== wanted) {
    throw new Error(`${spec.client} needs a ${wanted} repository, but ${repo.name} is ${repo.format}`);
  }
  const base = repoBaseUrl(repo.format, c.origin, repo.name);
  const plan: ClientPlan = {
    client: spec.client,
    repository: repo.name,
    baseUrl: base,
    files: [],
    env: {},
    commands: [],
    undo: [],
    warnings: [],
    outputs: {},
  };
  BUILDERS[spec.client]({ c, repo, base, plan });
  return plan;
}
