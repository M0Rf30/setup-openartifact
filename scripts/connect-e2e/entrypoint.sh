#!/usr/bin/env bash
# SPDX-FileCopyrightText: The OpenArtifact Authors
#
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Runs the action's main or post entrypoint by hand, the way the runner does,
# so a workflow can look at the machine between them. The runner only runs the
# post step after the last step of a job; this is how the e2e can assert that it
# removed what the main step wrote.
#
#   entrypoint.sh main   runs dist/main with static-token auth (ADMIN_TOKEN) and
#                        keeps the state the step saved
#   entrypoint.sh post   runs dist/post with that state
#   entrypoint.sh state  prints the saved connect state (JSON)
#
# Environment: OA_URL, ADMIN_TOKEN (main), CLIENTS (main, one client per line).
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
dir="${RUNNER_TEMP:?}/oa-entrypoint"
mkdir -p "$dir"
# The runner creates these files; the toolkit appends to them.
touch "$dir/env" "$dir/path" "$dir/output" "$dir/summary"

# The value of a saved state key (core.saveState writes `key<<delimiter` blocks).
state_value() {
  node -e '
    const fs = require("node:fs");
    // A key saved twice counts once, with its last value, as the runner reads the file.
    const all = [...fs.readFileSync(process.argv[1], "utf8").matchAll(new RegExp("^" + process.argv[2] + "<<(\\S+)\\n([\\s\\S]*?)\\n\\1$", "gm"))];
    if (!all.length) process.exit(1);
    process.stdout.write(all[all.length - 1][2]);
  ' "$dir/state" "$1"
}

case "${1:-}" in
  main)
    : > "$dir/state"
    env GITHUB_STATE="$dir/state" GITHUB_ENV="$dir/env" GITHUB_PATH="$dir/path" GITHUB_OUTPUT="$dir/output" GITHUB_STEP_SUMMARY="$dir/summary" \
      "INPUT_SERVER-URL=$OA_URL" "INPUT_AUTH-METHOD=token" "INPUT_TOKEN=$ADMIN_TOKEN" "INPUT_OA-VERSION=0.27.0" "INPUT_CLIENTS=$CLIENTS" \
      node "$root/dist/main/index.js"
    ;;
  post)
    STATE_mode=$(state_value mode) STATE_connect=$(state_value connect) \
      GITHUB_STATE="$dir/state-post" GITHUB_ENV="$dir/env" GITHUB_PATH="$dir/path" GITHUB_OUTPUT="$dir/output" GITHUB_STEP_SUMMARY="$dir/summary" \
      node "$root/dist/post/index.js"
    ;;
  state)
    state_value connect
    ;;
  *)
    echo "usage: entrypoint.sh main|post|state" >&2
    exit 2
    ;;
esac
