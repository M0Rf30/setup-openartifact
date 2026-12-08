#!/usr/bin/env python3
# SPDX-FileCopyrightText: The OpenArtifact Authors
#
# SPDX-License-Identifier: AGPL-3.0-or-later

"""Builds the local Maven repository the e2e's maven-central proxy fetches from.

The Maven and Gradle steps of the connect e2e resolve through OpenArtifact. If
that proxy pointed at Maven Central, a rate limit on the runner (HTTP 429) would
fail the job: Maven reports a failed plugin metadata fetch as "No plugin found
for prefix 'dependency'". The proxy points at this mirror instead, so Central is
only used here, once per job, by a downloader that retries.

The mirror holds what the fixture needs and nothing else:

* the files in maven-mirror.txt (the dependency plugin, the fixture dependency
  and their POMs and parents), downloaded from Central and checked against the
  SHA-256 in the list, so the mirror is the same on every run;
* the plugin metadata Maven reads to resolve `dependency:get`, written here
  with only the pinned plugin, so a newer plugin release on Central does not
  change the run;
* a .sha1 next to each file, which the clients fetch to verify it.

Usage: maven-mirror.py DIR
"""

import hashlib
import http.client
import os
import random
import sys
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor

CENTRAL = "https://repo.maven.apache.org/maven2"
LIST = os.path.join(os.path.dirname(os.path.abspath(__file__)), "maven-mirror.txt")
PLUGIN_VERSION = "3.8.1"
# Central rate-limits shared runner addresses for minutes at a time; the whole
# download keeps retrying for this long before the step fails.
GIVE_UP_AFTER = 600
RETRY_STATUS = {429, 500, 502, 503, 504}

METADATA = {
    "org/apache/maven/plugins/maven-metadata.xml": """<?xml version="1.0" encoding="UTF-8"?>
<metadata>
  <plugins>
    <plugin>
      <name>Apache Maven Dependency Plugin</name>
      <prefix>dependency</prefix>
      <artifactId>maven-dependency-plugin</artifactId>
    </plugin>
  </plugins>
</metadata>
""",
    # Maven looks in this group after the first one.
    "org/codehaus/mojo/maven-metadata.xml": """<?xml version="1.0" encoding="UTF-8"?>
<metadata>
  <plugins/>
</metadata>
""",
    "org/apache/maven/plugins/maven-dependency-plugin/maven-metadata.xml": f"""<?xml version="1.0" encoding="UTF-8"?>
<metadata>
  <groupId>org.apache.maven.plugins</groupId>
  <artifactId>maven-dependency-plugin</artifactId>
  <versioning>
    <latest>{PLUGIN_VERSION}</latest>
    <release>{PLUGIN_VERSION}</release>
    <versions>
      <version>{PLUGIN_VERSION}</version>
    </versions>
    <lastUpdated>20240101000000</lastUpdated>
  </versioning>
</metadata>
""",
}


def read_list() -> list[tuple[str, str]]:
    entries = []
    with open(LIST, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line and not line.startswith("#"):
                digest, path = line.split(None, 1)
                entries.append((digest, path))
    return entries


def fetch(url: str, deadline: float) -> bytes:
    """GET url, retrying rate limits, server errors and dropped connections until the deadline."""
    request = urllib.request.Request(url, headers={"User-Agent": "setup-oa-e2e"})
    delay = 2.0
    while True:
        wait = delay
        try:
            with urllib.request.urlopen(request, timeout=60) as response:
                return response.read()
        except urllib.error.HTTPError as e:
            if e.code not in RETRY_STATUS:
                raise RuntimeError(f"{url}: HTTP {e.code}") from e
            # A Retry-After given in seconds sets the delay.
            retry_after = e.headers.get("Retry-After", "")
            if retry_after.isdigit():
                wait = float(retry_after)
            failure = f"HTTP {e.code}"
        except (OSError, http.client.HTTPException) as e:
            failure = str(e)
        wait = min(wait, 60.0) + random.uniform(0, 1)
        if time.monotonic() + wait > deadline:
            raise RuntimeError(f"{url}: {failure}, still failing after {GIVE_UP_AFTER}s")
        print(f"{url}: {failure}, retrying in {wait:.0f}s", flush=True)
        time.sleep(wait)
        delay = min(delay * 2, 60.0)


def write(root: str, path: str, data: bytes) -> None:
    target = os.path.join(root, path)
    os.makedirs(os.path.dirname(target), exist_ok=True)
    with open(target, "wb") as f:
        f.write(data)
    with open(target + ".sha1", "w", encoding="ascii") as f:
        f.write(hashlib.sha1(data).hexdigest())


def main() -> None:
    root = sys.argv[1]
    deadline = time.monotonic() + GIVE_UP_AFTER
    entries = read_list()

    def download(entry: tuple[str, str]) -> None:
        digest, path = entry
        data = fetch(f"{CENTRAL}/{path}", deadline)
        got = hashlib.sha256(data).hexdigest()
        if got != digest:
            raise RuntimeError(f"{path}: sha256 {got}, expected {digest}")
        write(root, path, data)

    with ThreadPoolExecutor(max_workers=4) as pool:
        # Consuming the iterator raises the first failure.
        list(pool.map(download, entries))
    for path, body in METADATA.items():
        write(root, path, body.encode("utf-8"))
    print(f"mirrored {len(entries)} files from {CENTRAL} into {root}")


if __name__ == "__main__":
    main()
