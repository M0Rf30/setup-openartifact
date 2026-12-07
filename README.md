<!--
SPDX-FileCopyrightText: The OpenArtifact Authors

SPDX-License-Identifier: AGPL-3.0-or-later
-->

# setup-openartifact

A JavaScript GitHub Action (node24) that runs an **ephemeral
[OpenArtifact](https://github.com/openartifact/openartifact)** inside the job as a
dependency proxy. Package blobs are shared between jobs and runs through the
[`github-actions` storage backend](https://github.com/openartifact/openartifact/blob/main/docs/operations/github-actions-cache.md),
that is the GitHub Actions Cache, so there is nothing to host. Prototype for
[openartifact/openartifact#280](https://github.com/openartifact/openartifact/issues/280).

> **Status: prototype.** It works end to end (see the [e2e workflow](.github/workflows/e2e.yml)),
> but the measured numbers below say it does not beat a plain `actions/cache` for
> install speed. Read [Measured](#measured) before adopting it.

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
      - uses: M0Rf30/setup-openartifact@main   # pin a commit SHA in real use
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
      - uses: M0Rf30/setup-openartifact@main
        with:
          publish: "true"
          publish-mode: immediate     # on-close is capped at ~150 blobs, see below
          publish-grace: "1200"       # max seconds to wait for the upload to drain
          fail-on-unpublished: "true"
      - run: npm ci
```

Maven (`maven: "true"` writes `~/.m2/settings.xml` with a `mirrorOf *` mirror unless the file exists):

```yaml
- uses: M0Rf30/setup-openartifact@main
  with: { maven: "true" }
- run: mvn -B verify
```

Docker has no environment switch: `dockerd` mirrors cannot map onto per-repository paths. Pull through the repository
name instead (the `docker-prefix` output, `127.0.0.1:8080/dockerhub` by default; `127.0.0.0/8` is allowed over HTTP by dockerd):

```yaml
- id: oa
  uses: M0Rf30/setup-openartifact@main
- run: docker pull ${{ steps.oa.outputs.docker-prefix }}/library/alpine:3.20
```

Containers that must reach the server need `host: 0.0.0.0` and a host-reachable address.

### Inputs

| input | default | |
|---|---|---|
| `version` | `0.27.0` | OpenArtifact release. `sha256` optionally pins the archive. |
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
* The database snapshot key is `setup-openartifact-db-<os>-v<server version>-pg<major>-<ref>-<run id>-<attempt>`. Restore tries the same ref, then `refs/heads/<default branch>`. The Postgres major version and server version are part of the key because a dump does not restore across them.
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
[Benchmark workflow](.github/workflows/benchmark.yml), seconds, one run (run-to-run noise is several seconds;
see the workflow summaries for others):

| scenario | action setup | npm | pip | go | installs | post step | job total |
|---|---|---|---|---|---|---|---|
| no cache (direct from upstream) | | 4 | 5 | 7 | **16** | | 20 |
| `actions/cache` cold (miss, then save) | | 11 | 5 | 13 | 29 | 3 | 45 |
| `actions/cache` warm | | 7 | 5 | 12 | **24** | | 39 |
| setup-openartifact cold, `immediate` publisher | 2 | 9 | 5 | 11 | 25 | **722** | 759 |
| setup-openartifact cold, `on-close` publisher | 3 | 8 | 5 | 9 | 22 | 122 | 156 |
| setup-openartifact warm (full cache) | 3 | 25 | 8 | 14 | **47** | 1 | 57 |
| setup-openartifact warm after `on-close` | 2 | 40 | 11 | 17 | 68 | 1 | 77 |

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
* [`e2e.yml`](.github/workflows/e2e.yml): publisher installs the fixture and publishes; the reader runs on a fresh runner with the upstream registries rejected by `iptables`, restores, installs again, and asserts that the local blob store was filled from the Actions cache, that `/metrics` shows the blob reads, and that at most 2% of the blobs fell back to the (blocked) upstream after a transient cache read failure (the clients retry, so the installs still pass). It also runs for pull requests, which only read.
* [`benchmark.yml`](.github/workflows/benchmark.yml): the table above.

## Limitations

* Linux runners only (`ubuntu-24.04` tested, x64 and arm64 archives supported, arm64 not run).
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
