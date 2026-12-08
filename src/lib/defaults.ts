// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Proxy repositories created when the `repositories` input is empty: one
 * anonymous-read proxy per package manager the action wires clients for. The
 * metadata TTL is a day so a restored database keeps answering without asking
 * the upstream again during that time.
 */
export const DEFAULT_REPOSITORIES = `apiVersion: openartifact.io/v1
kind: Repository
metadata: {name: npm-proxy}
spec: {format: npm, repo_type: proxy, upstream_url: "https://registry.npmjs.org", public: true, cache_ttl_seconds: 86400}
---
apiVersion: openartifact.io/v1
kind: Repository
metadata: {name: pypi-proxy}
spec: {format: pypi, repo_type: proxy, upstream_url: "https://pypi.org/simple", public: true, cache_ttl_seconds: 86400}
---
apiVersion: openartifact.io/v1
kind: Repository
metadata: {name: maven-central}
spec: {format: maven, repo_type: proxy, upstream_url: "https://repo.maven.apache.org/maven2", public: true, cache_ttl_seconds: 86400}
---
apiVersion: openartifact.io/v1
kind: Repository
metadata: {name: go-proxy}
spec: {format: go, repo_type: proxy, upstream_url: "https://proxy.golang.org", public: true, cache_ttl_seconds: 86400}
---
apiVersion: openartifact.io/v1
kind: Repository
metadata: {name: dockerhub}
spec: {format: docker, repo_type: proxy, upstream_url: "https://registry-1.docker.io", public: true}
`;

/** Release that is installed when the `version` input is empty. */
export const DEFAULT_VERSION = '0.28.0';
