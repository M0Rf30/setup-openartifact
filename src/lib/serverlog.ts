// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

/** One parsed server log line. Non-JSON lines (a panic, a crash trace) keep their text. */
export interface LogLine {
  level: string;
  message: string;
  error: string;
  raw: string;
}

const SIGNED_QUERY = /([?&](?:sig|sv|se|sp|st|spr|sr|skoid|sktid|skt|ske|sks|skv|X-Amz-Signature|X-Amz-Credential)=)[^&"\s\\]*/gi;

/**
 * Signed blob URLs can appear in error text. The job log of a public
 * repository is world-readable, so strip the signature parameters before the
 * server log is echoed.
 */
export function redact(line: string): string {
  return line.replace(SIGNED_QUERY, '$1***');
}

export function parseLog(text: string): LogLine[] {
  const lines: LogLine[] = [];
  for (const raw of text.split('\n')) {
    if (raw.trim() === '') continue;
    try {
      const obj: unknown = JSON.parse(raw);
      if (typeof obj === 'object' && obj !== null) {
        const rec = obj as Record<string, unknown>;
        const str = (v: unknown) => (typeof v === 'string' ? v : '');
        lines.push({
          level: str(rec['level']),
          message: str(rec['message']) || str(rec['msg']),
          error: str(rec['error']),
          raw,
        });
        continue;
      }
    } catch {
      // not JSON
    }
    lines.push({ level: 'raw', message: raw, error: '', raw });
  }
  return lines;
}

/** Details of an incomplete publication, or undefined when the shutdown flushed everything. */
export function findIncompletePublication(lines: readonly LogLine[]): { message: string; unpublished?: number } | undefined {
  for (const line of lines) {
    if (/GitHub cache publication incomplete/.test(line.message)) {
      const m = /(\d+) local blobs? remain unpublished/.exec(line.error);
      const detail = line.error ? `${line.message}: ${line.error}` : line.message;
      return m?.[1] ? { message: detail, unpublished: Number(m[1]) } : { message: detail };
    }
  }
  return undefined;
}

/** Warnings and errors of the server log worth surfacing as annotations. */
export function findProblems(lines: readonly LogLine[]): LogLine[] {
  return lines.filter(
    (l) =>
      (l.level === 'warn' || l.level === 'error' || l.level === 'raw') &&
      !/OPENARTIFACT_SECRET_KEY|HMAC key is stored unencrypted|vulnerability scanner not available/.test(l.message),
  );
}
