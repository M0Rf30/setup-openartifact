<!--
SPDX-FileCopyrightText: The OpenArtifact Authors

SPDX-License-Identifier: AGPL-3.0-or-later
-->

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/openartifact/setup-oa/main/assets/openartifact-mark-color-dark.svg">
    <img src="https://raw.githubusercontent.com/openartifact/setup-oa/main/assets/openartifact-mark-color.svg" alt="OpenArtifact" width="96">
  </picture>
</p>

# setup-oa

A JavaScript GitHub Action (node24) for [OpenArtifact](https://github.com/openartifact/openartifact),
the self-hosted artifact repository ([openartifact/openartifact#280](https://github.com/openartifact/openartifact/issues/280)). It has two modes:

| mode | what it does | selected by |
|---|---|---|
| [**connect**](#connect-mode) | Logs a job in to **your** OpenArtifact server (OIDC, no stored secret) and installs a checksum-verified `oa`. Optionally points the package managers at it, checks lockfiles, uploads, builds and promotes release bundles. | `server-url` is set (default) |
| [**ephemeral**](#ephemeral-mode) | Runs a throwaway server inside the job as a dependency proxy whose blobs live in the GitHub Actions Cache. Nothing to host. | no `server-url`, or `mode: ephemeral` |

> **Status: pre-1.0** (see [Releases and pinning](#releases-and-pinning)). Both modes run end to end in this repository's workflows
> ([connect](.github/workflows/connect-e2e.yml) against OpenArtifact 0.27.0 in a service container,
> [ephemeral](.github/workflows/e2e.yml)). The measured numbers in [Ephemeral mode](#measured) say it does
> not beat a plain `actions/cache` for install speed; read them before adopting it.

## Connect mode

```yaml
permissions:
  contents: read
  id-token: write          # lets the job request its GitHub OIDC token; nothing else is needed
jobs:
  build:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v7
      - uses: openartifact/setup-oa@<full-commit-sha>  # pin a commit SHA, see "Releases"
        with:
          server-url: https://oa.example.com
          clients: |
            npm=npm-all
            pip=pypi-all
      - run: npm ci && pip install -r requirements.txt
```

What happens, in order:

1. **`oa` is installed**: the `oa-version` release (default `latest`) for the runner's OS and architecture (Linux, macOS, Windows; x64 and arm64), verified against the release's `SHA256SUMS` (or `oa-sha256`), cached in the runner tool cache and added to `PATH`. An `oa` older than the commands you ask for (`check`, `bundle`, `upload`: 0.25.0; `cp`/`mv`: 0.26.0; `check-fail-on-vulnerable`: 0.27.0) is an error that names the version to raise to.
2. **The job logs in.** The action requests the job's ID token with `audience` (default: the `server-url`), exchanges it at `POST /api/v1/auth/oidc/exchange` for a short-lived deploy token of the service account the server's trust policy names, and masks it. Rate limits (429), 5xx and network errors are retried with the server's `Retry-After`; a refusal (401, which the server makes uniform on purpose) fails at once with a hint to check the audience and the trust policy. `auth-method: auto` (default) falls back to the `token` input when the OIDC login is impossible (no `id-token: write`, a fork pull request) and says so in a warning.
3. **`OA_SERVER` and `OA_TOKEN` are exported**, so every later `oa` call (and curl) is authenticated. Outputs: `server-url`, `token` (masked), `auth` (`oidc` or `token`), `oa-version`, `oa-path`.
4. **`clients`** configure the package managers (see below), **and** the operations run in a fixed order: `check`, `upload`, `bundle`, `promote`. A job summary lists what ran, without credentials. The post step logs out and deletes the generated files.

### Server side: the trust policy

A server administrator creates a service account, grants it access with a permission target, and declares which GitHub tokens it trusts ([`examples/declarative/ci-oidc.yaml`](https://github.com/openartifact/openartifact/blob/main/examples/declarative/ci-oidc.yaml)):

```yaml
apiVersion: openartifact.io/v1
kind: OIDCTrustPolicy
metadata: {name: github-main}
spec:
  issuer: https://token.actions.githubusercontent.com
  audience: https://oa.example.com        # = the action's `audience` (default: server-url)
  service_account: ci
  conditions:
    - {claim: repository, patterns: ["my-org/my-repo"]}
    - {claim: ref, patterns: ["refs/heads/main"]}
  token_ttl_seconds: 900
  enabled: true
```

The server must be able to reach `token.actions.githubusercontent.com`. Everything a job may do is bounded by the permission target of that service account: `read` on a repository to install and to check, `write` to upload, `read` on the sources and `write` on the stage repository to promote. A deploy token never gets `manage`.

### `clients`

One entry per package manager, either `client` (uses `repository`) or `client=repository`, separated by commas, spaces or newlines. The action asks the server for the repository's format and type, refuses a mismatch (a `npm` client on a PyPI repository), and writes the configuration the server's own client-setup help prescribes. **No token is written to a file unless the client cannot read it from the environment.**

| client | what is configured | credential |
|---|---|---|
| `npm` (`yarn`, `pnpm`) | a private `.npmrc` (`NPM_CONFIG_USERCONFIG`), `YARN_NPM_REGISTRY_SERVER`, `YARN_NPM_AUTH_TOKEN` | the file holds `${OA_TOKEN}`, not the token |
| `pip` (`pypi`, `uv`) | `PIP_INDEX_URL`, `UV_DEFAULT_INDEX` | in the URL (environment only) |
| `twine` | `TWINE_REPOSITORY_URL`, `TWINE_USERNAME`, `TWINE_PASSWORD` for uploads to a hosted repository | environment |
| `maven` (`mvn`) | a private `settings.xml` (appended to `MAVEN_ARGS` as `-s`, Maven 3.9+): server credentials, a `*` mirror for proxy and group repositories | `${env.OA_TOKEN}` |
| `gradle` | an init script in `$GRADLE_USER_HOME/init.d` (default `~/.gradle`): replaces the project repositories with the proxy or group, adds the hosted one, and sets the `maven-publish` target | reads `OA_TOKEN` from the environment |
| `go` (`golang`) | `GOPROXY` (a hosted repository adds `,direct` and `GONOSUMDB=*`; a proxy or group has no direct fallback) | in the URL |
| `docker` (`oci`, `podman`) | `docker login <host>` (undone with `docker logout`); output `docker-prefix` is `<host>/<repository>` | the daemon's credential store |
| `helm` | `helm repo add` (undone with `helm repo remove`) | helm's repository file |
| `cargo` | `CARGO_REGISTRIES_<NAME>_INDEX` and `_TOKEN` for the named registry | environment |
| `nuget` (`dotnet`) | `dotnet nuget add source` (undone in the post step) with the credentials in `NuGetPackageSourceCredentials_openartifact` | environment |

Outputs by client: `npm-registry`, `pypi-index`, `goproxy`, `docker-registry`, `docker-prefix`, `maven-settings`, `maven-url`, `gradle-init-script`, `cargo-registry`, `nuget-source`.

### Checks, uploads, bundles, promotion

```yaml
- uses: openartifact/setup-oa@<full-commit-sha>
  with:
    server-url: https://oa.example.com
    check: "true"                                  # before the build installs anything
    check-repository: npm-all
    check-lockfile: package-lock.json
    check-fail-on-vulnerable: "true"               # oa 0.27.0 and the server's OSV mirror
- run: npm ci && npm run build
- uses: openartifact/setup-oa@<full-commit-sha>            # a second call: the login is repeated, the operations differ
  with:
    server-url: https://oa.example.com
    upload: "true"
    upload-repository: releases-dev
    upload-files: dist/*
    bundle: "true"                                 # created from this build's uploads, sealed
    bundle-pipeline: releases
    promote: "true"
    promote-stage: prod
    result-file: release.json
```

* **check** runs `oa check` per lockfile. A dependency that is held or not found fails the step (`check-fail: false` only reports); `check-fail-on-unknown` also fails on a proxy that has not cached the package yet, `check-fetch` asks for the metadata first. The reports are the `check-report` output (JSON) and the summary table.
* **upload** runs `oa upload` with build metadata (`build-name`/`build-number`/`build-url`/`vcs-revision` default to the repository, run number, run URL and commit), `upload-properties`, `upload-target-path` and `upload-flat`. Output: `uploaded` (JSON), `uploaded-count`.
* **bundle** creates the bundle (name defaults to the repository name, version to the tag), adds the build's uploads (`bundle-from-build`) and/or `bundle-paths`, and seals it (`gpg-key` signs the manifest). A re-run finds the bundle: a draft is completed, a sealed one is left alone. Outputs: `bundle` (`name@version`), `bundle-state` (`draft` or `sealed`), `bundle-stage` (the pipeline stage it is at; promotion moves the stage, not the state).
* **promote** moves a sealed bundle to a pipeline stage (`oa promote`), or copies or moves packages between repositories (`promote-type: copy|move`, `oa cp`/`oa mv`, a dry run first by default). Promoting a bundle that already is at the stage does nothing. A bundle has no server-side dry run, so the action inspects the sealed bundle first (`promote-dry-run: only` stops there).

### Inputs

All inputs are in [`action.yml`](action.yml). The connect ones:

| group | inputs |
|---|---|
| server and `oa` | `server-url`, `mode`, `oa-version` (default `latest`), `oa-sha256` |
| login | `auth-method` (`auto`, `oidc`, `token`), `audience`, `policy`, `token` |
| package managers | `clients`, `repository` |
| upload | `upload`, `upload-repository`, `upload-files`, `upload-target-path`, `upload-flat`, `upload-properties` |
| build metadata | `build-name`, `build-number`, `build-url`, `vcs-revision` |
| bundle | `bundle`, `bundle-name`, `bundle-version`, `bundle-description`, `bundle-pipeline`, `bundle-from-build`, `bundle-repository`, `bundle-paths`, `gpg-key` |
| promote | `promote`, `promote-type`, `promote-stage`, `promote-notes`, `promote-target`, `promote-source`, `promote-packages`, `promote-sha256`, `promote-path`, `promote-force`, `promote-dry-run` |
| check | `check`, `check-repository`, `check-lockfile`, `check-fail`, `check-fetch`, `check-no-dev`, `check-vulnerabilities`, `check-fail-on-vulnerable`, `check-fail-on-unknown` |
| report | `result-file` |

### Security notes (connect mode)

* **Prefer OIDC to a stored token.** With `id-token: write` the job holds no long-lived secret. The exchanged token is a deploy token that lives 60 to 3600 seconds (the policy's `token_ttl_seconds`). The server cannot revoke it earlier (the exchange response carries no token id), so a leaked one is valid until it expires: keep the TTL short.
* **`id-token: write` is a permission of the whole job**: any step of that job (every third-party action, every `postinstall` script) can request an ID token for any audience and use what that audience accepts. Grant it to the jobs that need it, not at workflow level. Scope the server's policy with `conditions` (`repository`, `ref`, `environment`, `workflow_ref`...), and use one audience per server, never a shared one.
* **Fork pull requests do not get an OIDC token.** `auto` falls back to `token`; do not give secrets to such jobs. Use `pull_request` (not `pull_request_target`) for untrusted code.
* A wrong `audience` or an unmatched policy is a plain failure with no retry; the server does not say which condition failed.
* The token is masked (`core.setSecret`) and exported as `OA_TOKEN` to the rest of the job. Config files reference it by environment variable (npm, Maven, Gradle) or are written `0600` inside a `0700` directory of `RUNNER_TEMP`; they are deleted in the post step, and `docker logout`, `helm repo remove` and `dotnet nuget remove source` undo the logins that live outside the job's files.
* The `oa` archive is checked against the release's `SHA256SUMS`, which proves integrity, not authenticity (the sigstore bundle is not verified). Pin `oa-sha256` and `oa-version` for a stronger guarantee.
* Plain `http://` is meant for a server on the runner (loopback); for any other host the action warns that the token and the packages travel unencrypted. Use `https`. Docker treats `localhost` and `127.0.0.0/8` registries as insecure on its own; for another address, configure the daemon.
* The action only talks to `server-url`, the OIDC token endpoint and `github.com` (the `oa` release).

### Limitations (connect mode)

* Cargo: only the named registry is configured. Replacing crates.io with a proxy or group needs `[source]` tables, which cargo cannot take from the environment: write a `.cargo/config.toml` (the action warns).
* Go: `cmd/go` refuses to send credentials to a plain-http proxy. With an `http://` server the action sets `GOPROXY` without them (and warns), so only a repository that allows anonymous reads works; use https for private Go repositories.
* Maven needs 3.9+ (`MAVEN_ARGS`); Gradle needs a version that runs `init.d` scripts (all current ones). The Gradle init script is replaced on every run and removed afterwards.
* A job that runs the action twice with the same client keeps the last configuration; the first one's files go in the post step.
* The server has no REST endpoint that renders client-setup snippets (only the MCP `client_setup` tool), so the action mirrors the URL layout of `internal/clientsetup`. A server release that changes it needs an action release.

## Ephemeral mode

Runs an **ephemeral [OpenArtifact](https://github.com/openartifact/openartifact)** inside the job as a dependency proxy. Package blobs are shared between jobs and runs through the
[`github-actions` storage backend](https://github.com/openartifact/openartifact/blob/main/docs/operations/github-actions-cache.md),
that is the GitHub Actions Cache, so there is nothing to host. The inputs and outputs below apply when `server-url` is not set.

## What it does

Main step:

1. Downloads the release binary (`openartifact` + `resetpw`, sha256 verified, cached in the runner tool cache) while it starts a **private native PostgreSQL** from the runner's preinstalled binaries and restores the **database snapshot** from the Actions cache. About 1 s each, in parallel.
2. Writes the runner's cache credential to a `0600` file and starts the server with `ACTIONS_RUNTIME_TOKEN_FILE` and `ACTIONS_RESULTS_URL` **in the server's environment only**. They are never exported to the job, never logged, and registered with `core.setSecret`.
3. Bootstraps the admin, mints a short-lived access token, applies the declarative `repositories` manifest over the API (default: anonymous-read proxies for npm, PyPI, Maven Central, Go and Docker Hub).
4. Exports client configuration (`NPM_CONFIG_REGISTRY`, `YARN_NPM_REGISTRY_SERVER`, `PIP_INDEX_URL`, `UV_DEFAULT_INDEX`, `GOPROXY`, `OPENARTIFACT_URL`) and sets outputs. Optionally writes a Maven `settings.xml` mirror.

Post step (always runs):

1. In a publisher with `publish-mode: immediate`, waits (up to `publish-grace`) until the server stops uploading.
2. SIGTERM, then waits for the graceful shutdown (it flushes pending publication).
3. Surfaces the server's *"publication incomplete"* warning as an action warning, or as a failure with `fail-on-unpublished: true`.
4. `pg_dump` and a cache save of the snapshot, only when `publish: true`.
5. Stops PostgreSQL and removes the credential files. Writes a job summary.

## Usage

Reader (every job and every pull request):

```yaml
jobs:
  build:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v7
      - uses: openartifact/setup-oa@<full-commit-sha>  # pin a commit SHA, see "Releases"
      - run: npm ci        # NPM_CONFIG_REGISTRY, PIP_INDEX_URL, GOPROXY are already set
      - run: pip install -r requirements.txt
      - run: go mod download
```

Publisher (push to the default branch only):

```yaml
on:
  push:
    branches: [main]
jobs:
  warm:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v7
      - uses: openartifact/setup-oa@<full-commit-sha>
        with:
          publish: "true"
          publish-mode: immediate     # on-close is capped at ~150 blobs, see below
          publish-grace: "1200"       # max seconds to wait for the upload to drain
          fail-on-unpublished: "true"
      - run: npm ci
```

Maven (`maven: "true"` writes `~/.m2/settings.xml` with a `mirrorOf *` mirror unless the file exists):

```yaml
- uses: openartifact/setup-oa@<full-commit-sha>
  with: { maven: "true" }
- run: mvn -B verify
```

Docker has no environment switch: `dockerd` mirrors cannot map onto per-repository paths. Pull through the repository
name instead (the `docker-prefix` output, `127.0.0.1:8080/dockerhub` by default; `127.0.0.0/8` is allowed over HTTP by dockerd):

```yaml
- id: oa
  uses: openartifact/setup-oa@<full-commit-sha>
- run: docker pull ${{ steps.oa.outputs.docker-prefix }}/library/alpine:3.20
```

Containers that must reach the server need `host: 0.0.0.0` and a host-reachable address.

### Inputs

| input | default | |
|---|---|---|
| `version` | `0.28.0` | OpenArtifact release. `sha256` optionally pins the archive. |
| `publish` | `false` | Publish blobs and the DB snapshot. Trusted publisher jobs only. |
| `publish-mode` | `on-close` | `on-close` or `immediate` (needs `publish`). |
| `publish-grace` | `0` | Max seconds the post step waits for `immediate` uploads to drain before SIGTERM. |
| `fail-on-unpublished` | `false` | Fail the job when blobs remain unpublished. |
| `concurrent-jobs`, `concurrent-publishers` | `1`, server default | The server's `concurrentJobs`/`concurrentPublishers` (share of the rate limits). Same value in every job. |
| `storage-options` | | Extra `key=value,...` storage options (`prefix`, `maxBlobBytes`, ...). |
| `repositories` | npm, pypi, maven-central, go, dockerhub proxies | Declarative manifest (YAML documents). |
| `npm-repository`, `pypi-repository`, `go-repository`, `maven-repository`, `docker-repository` | first proxy/group of the format | Which repository clients use. |
| `snapshot`, `snapshot-prefix`, `default-branch` | `true`, `setup-openartifact-db`, `main` | Database snapshot cache. |
| `configure-clients`, `maven` | `true`, `false` | Export client env / write `settings.xml`. |
| `host`, `port`, `shutdown-timeout` | `127.0.0.1`, `8080`, `150` | |

Outputs: `url`, `npm-registry`, `pypi-index`, `goproxy`, `maven-mirror`, `docker-registry`, `docker-prefix`,
`storage-path`, `log-file`, `snapshot-restored`, `snapshot-key`, `startup-seconds`.

## Reader versus publisher

Only a trusted job on the default branch should publish. Pull-request jobs read only:
GitHub scopes cache entries to the ref, a PR can read `main`'s entries but cannot write to them, and PR-scoped entries
count against the repository's cache quota and can displace `main`'s.

* `publish: false` is **client policy, not a reduced grant**: the runtime token still lets any code in the job write cache entries.
* The database snapshot key is `setup-openartifact-db-<os>-v<server version>-pg<major>-<ref>-<run id>-<attempt>`. Restore tries the same ref, then `refs/heads/<default branch>`. The `setup-openartifact-db` prefix predates the repository's name `setup-oa` and stays: renaming it would orphan every existing snapshot. The Postgres major version and server version are part of the key because a dump does not restore across them.
* A restored database does not need to be complete: blobs missing from the cache are fetched from the upstream and stored locally again. Unpublished blobs therefore cost time, not correctness.

## Rate limits and what they mean

The backend paces itself under GitHub's per-repository service limits (see the OpenArtifact doc):

* **150 write RPCs/min** (`concurrentPublishers` divides it). Publishing a blob takes a create and a finalize, so at most about **75 blobs/min**. Measured: 847 blobs published in 12 min (0.85 s/blob).
* **1,200 lookups/min** (`concurrentJobs` divides it). The reader does one lookup per blob, serialised at about 50 ms. Measured: about 20 blobs/s, so a 400-package `npm ci` spends at least 20 s on pacing alone.
* The server's final flush on shutdown is a hard-coded two minutes: `on-close` publishes about 150 blobs and then reports the rest unpublished. Use `publish-mode: immediate` with `publish-grace` for a large first warm-up, or accept that the cache fills over several runs.
* A blob gets three failed attempts per job. A reservation killed by a deadline can stay unfinished for a while, and the next job's publication of that blob fails with `CreateCacheEntry HTTP 409` until it expires.
* Other users of the repository's cache share the same limits. During the benchmark, a concurrent publisher made a reader's lookups fail (`remote cache unavailable`) for three blobs, which then fell back to the upstream.

## Security notes

From the OpenArtifact doc, and what this action does about them:

* The runtime token is a bearer for the job's cache. It is handed to the server as a file (`0600`, in a `0700` directory under `RUNNER_TEMP`, deleted in the post step); the server's environment is built from scratch and does not inherit the job's.
* **Same-user processes can read the token file.** A postinstall script of a dependency runs as the same user as the server and can read it, then write cache entries. Treat the job as the trust boundary; keep dependency installs out of publisher jobs that you do not already trust, or pin and review lockfiles.
* The Actions cache is readable by every job that can read the ref. Publish only packages that are fine for all of them. Never publish a private registry through it.
* The database snapshot contains the hashed admin credential, the server's generated HMAC key and token hashes, and is cache-readable like the blobs. The action does not rely on any of them: every start resets the admin password to a fresh random value (`resetpw` on a restored database, bootstrap on an empty one) and the access token it mints dies with the job. `OPENARTIFACT_SECRET_KEY` is left unset (a random per-job key would make restored stored secrets unreadable), so do not put upstream credentials or webhook secrets into `repositories`.
* The server listens on loopback and serves anonymous reads for the default repositories. Do not use `host: 0.0.0.0` on runners that expose the network to untrusted code.
* The server binary comes from the release's `SHA256SUMS`: that is integrity, not authenticity (the sigstore bundle is not verified). Pin `sha256` for a stronger guarantee.
* Signed object-storage query parameters (`sig=`, `se=`, ...) are redacted from the server log the post step echoes.

## Measured

`ubuntu-24.04`, fixture: npm (408 packages, `npm ci`), pip (13 pins), go (3 modules), empty client-side caches.
Measured with a one-off benchmark workflow (since removed, it is in the git history), seconds, one run (run-to-run noise is several seconds;
the numbers are not tracked):

| scenario | action setup | npm | pip | go | installs | post step | job total |
|---|---|---|---|---|---|---|---|
| no cache (direct from upstream) | | 4 | 5 | 7 | **16** | | 20 |
| `actions/cache` cold (miss, then save) | | 11 | 5 | 13 | 29 | 3 | 45 |
| `actions/cache` warm | | 7 | 5 | 12 | **24** | | 39 |
| setup-oa cold, `immediate` publisher | 2 | 9 | 5 | 11 | 25 | **722** | 759 |
| setup-oa cold, `on-close` publisher | 3 | 8 | 5 | 9 | 22 | 122 | 156 |
| setup-oa warm (full cache) | 3 | 25 | 8 | 14 | **47** | 1 | 57 |
| setup-oa warm after `on-close` | 2 | 40 | 11 | 17 | 68 | 1 | 77 |

Action start (download, Postgres, snapshot restore, server, declarative apply): about 2.3 s
(download 1.0, native Postgres 1.6, restore 0.3 + load 0.3, server 0.2, apply 0.1; the first four overlap).
Native Postgres `initdb` + start takes 1.2 s; pulling `postgres:16-alpine` takes 4.2 s and 5.8 s with start. The server as a release tarball takes
0.7 s against 2.4 s for pulling the container image.

How to read it:

* Runner-to-registry bandwidth is very high, so installing 400 packages straight from npm takes seconds. A cache that replaces it must be faster than that, and the Actions-cache-backed proxy is not: reads are lookup-paced (about 50 ms per blob).
* The first publisher pays about 12 minutes of post-step time for 847 blobs (a warm run reads back only about 470 of them; the rest were stored but not needed by the installs, [INFERENCE] proxy metadata documents).
* Where it can pay off is not speed: it keeps CI working when an upstream is rate-limited or down (Docker Hub pull limits, flaky registries), and gives hermetic runs. The e2e workflow shows the second: the reader job runs with every upstream address rejected by the firewall and still installs everything. [INFERENCE] for the first.

## Verification in this repository

* [`ci.yml`](.github/workflows/ci.yml): typecheck, lint, unit tests, `dist/` drift check, REUSE.
* [`connect-e2e.yml`](.github/workflows/connect-e2e.yml): connect mode against OpenArtifact 0.27.0 (service container and PostgreSQL), provisioned over the admin API with [`scripts/connect-e2e`](scripts/connect-e2e). OIDC login with a trust policy for this repository and no static token; a wrong audience is rejected; npm publish and install, PyPI (twine upload, pip install), Docker (login, push, pull) with the public registries blocked from the runner, raw upload, bundle and promotion through pipeline stages, `oa cp`, `oa check` failing on a missing dependency and on a vulnerable one (the server's OSV mirror serves one advisory), Maven, Gradle, Go, Helm, Cargo and NuGet logins (Maven and Gradle also resolve a dependency, through a proxy whose upstream is a [local mirror](scripts/connect-e2e/maven-mirror.py) of the few files they need, so a rate limit on Maven Central cannot fail the run), the static-token path and its failures, the post step (run by hand with [`entrypoint.sh`](scripts/connect-e2e/entrypoint.sh), since a runner runs it only after the last step) removing the Docker login, the Helm repository, the NuGet source and every generated file, and `oa` installs on arm64 Linux, macOS and Windows.
* [`e2e.yml`](.github/workflows/e2e.yml): publisher installs the fixture and publishes; the reader runs on a fresh runner with the upstream registries rejected by `iptables`, restores, installs again, and asserts that the local blob store was filled from the Actions cache, that `/metrics` shows the blob reads, and that at most 2% of the blobs fell back to the (blocked) upstream after a transient cache read failure (the clients retry, so the installs still pass). It also runs for pull requests, which only read.

## Releases and pinning

Pin the action to a **full commit SHA** and let Dependabot move it:

```yaml
- uses: openartifact/setup-oa@<full-commit-sha> # v0.1.0
```

Releases are plain semver tags (`vX.Y.Z`), like the other OpenArtifact satellites; there is no moving major tag
such as `v0`, because a mutable tag lets whoever controls it change what runs with your `id-token: write`.
`dist/` is committed and CI fails if it differs from a fresh build, so a SHA is exactly what runs.

Each release ([`release.yml`](.github/workflows/release.yml)) carries `setup-oa-vX.Y.Z.tar.gz` (`action.yml`, `dist/`, `LICENSE`, `README.md`),
its `.sha256`, a keyless cosign bundle and a GitHub build provenance attestation. Verify one with:

```sh
gh attestation verify setup-oa-v0.1.0.tar.gz --repo openartifact/setup-oa
cosign verify-blob setup-oa-v0.1.0.tar.gz --bundle setup-oa-v0.1.0.tar.gz.sigstore.json \
  --certificate-identity-regexp '^https://github.com/openartifact/setup-oa/\.github/workflows/release\.yml@refs/tags/v' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

To cut a release: bump `version` in `package.json` (and `package-lock.json`) in a pull request, merge it, then push the tag
`v<version>` on `main`. The workflow refuses a tag that does not match `package.json` or is not on `main`.

## Limitations

* Ephemeral mode: Linux runners only (`ubuntu-24.04` tested, x64 and arm64 archives supported, arm64 not run). Connect mode runs on Linux, macOS and Windows.
* Needs the runner's PostgreSQL 16+ binaries including `pg_trgm` (`/usr/lib/postgresql/<major>/bin`, present on GitHub-hosted Ubuntu images); self-hosted runners must provide them. No Postgres install fallback.
* Docker cannot be wired through the environment (see Usage).
* Server and Postgres major version are baked into the snapshot key, so an upgrade starts from an empty database (blobs remain valid).

## Development

```sh
npm ci
npm run typecheck && npm run lint && npm test
npm run build      # rewrites dist/, which is committed; CI fails if it is stale
```

AGPL-3.0-or-later, like OpenArtifact.
