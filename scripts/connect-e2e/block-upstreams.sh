#!/usr/bin/env bash
# SPDX-FileCopyrightText: The OpenArtifact Authors
#
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Makes the public package registries unreachable from the runner (REJECT, so a
# fetch fails at once). The OpenArtifact server runs in a container and keeps
# its egress, so whatever a client installs afterwards came through the server.
# Mirrors the "Block the upstream registries" step of e2e.yml.
set -euo pipefail

hosts="registry.npmjs.org pypi.org files.pythonhosted.org proxy.golang.org sum.golang.org repo.maven.apache.org repo1.maven.org plugins.gradle.org plugins-artifacts.gradle.org services.gradle.org index.crates.io static.crates.io crates.io api.nuget.org globalcdn.nuget.org"
for round in 1 2 3; do
  for h in $hosts; do
    for ip in $(getent ahosts "$h" | awk '{print $1}' | sort -u); do
      case "$ip" in
        *:*) sudo ip6tables -C OUTPUT -d "$ip" -j REJECT 2>/dev/null || sudo ip6tables -A OUTPUT -d "$ip" -j REJECT ;;
        *) sudo iptables -C OUTPUT -d "$ip" -j REJECT 2>/dev/null || sudo iptables -A OUTPUT -d "$ip" -j REJECT ;;
      esac
    done
  done
  sleep 1
done
for u in https://registry.npmjs.org/express https://pypi.org/simple/flask/ https://repo.maven.apache.org/maven2/ https://proxy.golang.org/github.com/spf13/cobra/@v/list; do
  if curl -fsS --max-time 5 -o /dev/null "$u" 2>/dev/null; then
    echo "::error::$u is still reachable"
    exit 1
  fi
done
echo "upstream registries are blocked"
