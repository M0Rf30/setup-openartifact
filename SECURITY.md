<!--
SPDX-FileCopyrightText: The OpenArtifact Authors

SPDX-License-Identifier: AGPL-3.0-or-later
-->

# Security Policy

## Reporting a vulnerability

Report security problems in this action **privately**, the same way as for OpenArtifact itself: by email to **morf3089@gmail.com**, as described in OpenArtifact's [security policy](https://github.com/openartifact/openartifact/blob/main/SECURITY.md). Do not open public issues or pull requests for security problems.

Problems in the action include, for example:

- a token (OIDC, runtime, admin, exchanged) that reaches a log, an output, a summary, a generated file or the cache,
- a client setup that sends a credential to a host other than the configured server,
- a generated file or login that survives the post step,
- an `oa` or server binary that is installed without its checksum being verified.

A problem in the OpenArtifact server belongs to the OpenArtifact report.

Include, where possible, the action version or commit, the mode, the workflow and the log.

## Supported versions

Fixes are released as a new version. Only the latest release is supported.
