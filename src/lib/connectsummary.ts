// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ClientPlan } from './clientconfig.ts';
import type { OpsResult } from './ops.ts';

export interface SummaryInput {
  serverUrl: string;
  auth: 'oidc' | 'token';
  expiresAt?: string;
  oaVersion: string;
  clients: Pick<ClientPlan, 'client' | 'repository' | 'baseUrl'>[];
  ops?: OpsResult;
}

const cell = (value: string | number | undefined): string =>
  String(value ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ');

function table(head: string[], rows: (string | number | undefined)[][]): string {
  return [`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`)].join('\n');
}

/** The job summary of connect mode, as markdown. It never contains a credential. */
export function renderSummary(s: SummaryInput): string {
  const out: string[] = ['### setup-openartifact (connect)', ''];
  out.push(
    table(
      ['', ''],
      [
        ['Server', s.serverUrl],
        ['Authentication', s.auth === 'oidc' ? `GitHub OIDC exchange${s.expiresAt ? `, token valid until ${s.expiresAt}` : ''}` : 'static token'],
        ['oa', s.oaVersion],
      ],
    ),
  );
  if (s.clients.length > 0) {
    out.push('', '**Clients**', '', table(['Client', 'Repository', 'URL'], s.clients.map((c) => [c.client, c.repository, c.baseUrl])));
  }
  const ops = s.ops;
  if (ops) {
    if (ops.reports.length > 0) {
      out.push(
        '',
        `**Check: ${ops.check}**`,
        '',
        table(
          ['Lockfile', 'Available', 'Held', 'Not found', 'Unknown', 'Vulnerable'],
          ops.reports.map((r) => [
            r.lockfile,
            r.summary['available'] ?? 0,
            r.summary['held'] ?? 0,
            r.summary['not_found'] ?? 0,
            r.summary['unknown'] ?? 0,
            r.vulnerabilities === undefined ? '-' : r.vulnerabilities === 'checked' ? (r.vulnerable ?? 0) : 'not checked',
          ]),
        ),
      );
      const problems = ops.reports.flatMap((r) => (r.results ?? []).filter((x) => x.status !== 'available' || (x.vulnerabilities?.length ?? 0) > 0));
      if (problems.length > 0) {
        out.push(
          '',
          table(
            ['Package', 'Version', 'Status', 'Advisories'],
            problems.slice(0, 50).map((p) => [p.package, p.version, p.status, (p.vulnerabilities ?? []).map((v) => `${v.id} (${v.severity})`).join(', ')]),
          ),
        );
      }
    }
    if (ops.uploaded.length > 0) {
      out.push('', '**Uploaded**', '', table(['Repository', 'Path', 'sha256', 'Size'], ops.uploaded.map((u) => [u.repo, u.path, u.sha256.slice(0, 12), u.size])));
    }
    if (ops.bundle) {
      const b = ops.bundle;
      out.push('', `**Bundle** ${b.bundle} ${b.version}: ${b.state}${b.current_stage ? `, stage ${b.current_stage}` : ''}${b.url ? ` ([open](${b.url}))` : ''}`);
    }
    if (ops.transfers.length > 0) {
      out.push(
        '',
        table(
          ['Operation', 'From', 'To', 'Dry run', 'Copied', 'Existing', 'Replaced'],
          ops.transfers.map((t) => [t.operation, t.source, t.target, t.dry_run ? 'yes' : 'no', t.copied, t.existing, t.replaced]),
        ),
      );
    }
    if (ops.failure) out.push('', `**Failed:** ${cell(ops.failure)}`);
  }
  return out.join('\n');
}
