#!/usr/bin/env python3
# SPDX-FileCopyrightText: The OpenArtifact Authors
#
# SPDX-License-Identifier: AGPL-3.0-or-later

"""Builds a one-advisory OSV export for the local OSV mirror of the e2e.

The server fetches <base>/<Ecosystem>/all.zip (docs/security/osv-mirror.md,
"Air-gapped installs"). This writes <dir>/npm/all.zip with the real advisory
GHSA-xvch-5gv4-984h (minimist before 0.2.4), so the vulnerable lockfile of the
e2e is affected and the other fixtures are not, without downloading the
multi-megabyte public export.

Usage: osv-mirror.py DIR
"""

import json
import os
import sys
import zipfile

ADVISORY = {
    "schema_version": "1.6.0",
    "id": "GHSA-xvch-5gv4-984h",
    "modified": "2026-01-01T00:00:00Z",
    "published": "2021-09-01T00:00:00Z",
    "aliases": ["CVE-2021-44906"],
    "summary": "Prototype Pollution in minimist",
    "severity": [{"type": "CVSS_V3", "score": "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H"}],
    "affected": [
        {
            "package": {"ecosystem": "npm", "name": "minimist"},
            "ranges": [{"type": "SEMVER", "events": [{"introduced": "0"}, {"fixed": "0.2.4"}]}],
        }
    ],
    "database_specific": {"severity": "CRITICAL"},
}


def main() -> None:
    out = os.path.join(sys.argv[1], "npm")
    os.makedirs(out, exist_ok=True)
    with zipfile.ZipFile(os.path.join(out, "all.zip"), "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr(ADVISORY["id"] + ".json", json.dumps(ADVISORY))


if __name__ == "__main__":
    main()
