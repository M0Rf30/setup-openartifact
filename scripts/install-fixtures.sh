#!/usr/bin/env bash
# SPDX-FileCopyrightText: The OpenArtifact Authors
#
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Installs the fixture projects (npm, pip, go) with empty client-side caches
# unless FIXTURE_CACHE_DIR points at a restored one, and prints one
# "<name>_seconds=<n>" line per project. Clients pick the registry from the
# environment (NPM_CONFIG_REGISTRY, PIP_INDEX_URL, GOPROXY), which is how the
# setup-openartifact action wires them.
#
# Usage: scripts/install-fixtures.sh [npm|pip|go|maven|docker ...]   (default: npm pip go)
# docker needs DOCKER_PREFIX, the action's docker-prefix output.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cache="${FIXTURE_CACHE_DIR:-$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/fixture-cache.XXXXXX")}"
work="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/fixture-work.XXXXXX")"
mkdir -p "$cache"
projects=("$@")
[ ${#projects[@]} -gt 0 ] || projects=(npm pip go)

now() { date +%s.%N; }
elapsed() { awk -v a="$1" -v b="$2" 'BEGIN { printf "%.1f", b - a }'; }

install_npm() {
	rm -rf "$work/npm" && cp -r "$root/fixtures/npm" "$work/npm"
	(cd "$work/npm" && npm_config_cache="$cache/npm" npm ci --no-audit --no-fund --ignore-scripts --loglevel=warn)
	test "$(find "$work/npm/node_modules" -name package.json -not -path '*/node_modules/*/node_modules/*' | wc -l)" -gt 300
}

install_pip() {
	rm -rf "$work/venv" && python3 -m venv "$work/venv"
	PIP_CACHE_DIR="$cache/pip" "$work/venv/bin/pip" install --quiet --disable-pip-version-check -r "$root/fixtures/pip/requirements.txt"
	"$work/venv/bin/python" -c 'import flask, requests, yaml'
}

install_go() {
	rm -rf "$work/go" && cp -r "$root/fixtures/go" "$work/go"
	(cd "$work/go" && GOMODCACHE="$cache/gomod" GOFLAGS=-modcacherw go mod download && GOMODCACHE="$cache/gomod" GOFLAGS=-modcacherw go build ./...)
}

install_maven() {
	# The plugin is pinned: an unpinned goal would resolve the newest one from maven-metadata.xml.
	mvn --batch-mode --quiet --no-transfer-progress --file "$root/fixtures/maven/pom.xml" -Dmaven.repo.local="$cache/m2" \
		org.apache.maven.plugins:maven-dependency-plugin:3.8.1:resolve
	test -f "$cache/m2/org/apache/commons/commons-lang3/3.17.0/commons-lang3-3.17.0.jar"
}

install_docker() {
	local ref="${DOCKER_PREFIX:?DOCKER_PREFIX is not set}/library/alpine:3.20"
	docker image rm -f "$ref" >/dev/null 2>&1 || true
	docker pull --quiet "$ref"
	docker run --rm "$ref" true
}

for p in "${projects[@]}"; do
	t0="$(now)"
	"install_$p"
	t1="$(now)"
	echo "${p}_seconds=$(elapsed "$t0" "$t1")"
done
rm -rf "$work"
