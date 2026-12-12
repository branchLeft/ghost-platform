import { attachAll } from './attach.js';
import type { AttachResult, WorkEntry } from './attach.js';
import type { AttachClient } from './client.js';

/** The command's whole behaviour, with every effect passed in, so the entry
 * point is wiring only and a test can run it end to end. */
export interface AttachIo {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readText(path: string): string;
  /** Writes the file whole: a temporary file beside it, synced, then renamed,
   * closed to other users, so a reader sees all of it or none of it. */
  writeFileAtomic(path: string, text: string): void;
  stderr(text: string): void;
  client(options: { baseUrl: string; token: () => string }): AttachClient;
}

export const USAGE =
  'usage: ZITADEL_URL=... ZITADEL_TOKEN_FILE=... IDENTITY_AWAITING_FILE=... IDENTITY_RESULTS_FILE=... attach\n' +
  '  IDENTITY_AWAITING_FILE: {"version":1,"awaiting":[{"accountId":"<uuid>","siteName":"<name>","signupKey":"<64 hex>"}]}, at most 100 entries\n' +
  '  IDENTITY_RESULTS_FILE: written whole, {"version":1,"results":[{"accountId":"<uuid>","outcome":"attached","organisationId":"<id>"} | {"accountId":"<uuid>","outcome":"failed","code":"<CODE>"}]}\n';

/** No variable that would hold a database login may be present: this command
 * holds the identity credential and nothing that reaches the register. Checked by
 * name and by value (a connection address under any name, or a key=value
 * connection string), so a login handed to it by mistake stops it before it
 * reads anything. Only the names are ever reported. */
const DATABASE_VARIABLE = /(^PG)|DATABASE|POSTGRES|(^|_)DB(_|$)/i;
const DATABASE_VALUE =
  /(postgres(ql)?|mysql|mariadb|mongodb(\+srv)?):\/\/|jdbc:|\bdbname\s*=|\bhost\s*=\S+.*\bpassword\s*=/i;

export function databaseVariables(env: Readonly<Record<string, string | undefined>>): string[] {
  return Object.keys(env)
    .filter((name) => {
      const value = env[name] ?? '';
      return value !== '' && (DATABASE_VARIABLE.test(name) || DATABASE_VALUE.test(value));
    })
    .sort();
}

export const MAX_ENTRIES = 100;
const MAX_WORKLIST_BYTES = 1024 * 1024;

/** The link an invitation carries must point at the sign-in service over https
 * (or a loopback address, for a local run) and carry the two values the page
 * needs to accept the invitation. */
export function inviteTemplateProblem(template: string): string | null {
  if (!/^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1)[:/])/.test(template)) {
    return 'ZITADEL_INVITE_URL_TEMPLATE must be an https:// address (http:// only for localhost)';
  }
  if (!template.includes('{{.Code}}') || !template.includes('{{.UserID}}')) {
    return 'ZITADEL_INVITE_URL_TEMPLATE must contain {{.Code}} and {{.UserID}}';
  }
  return null;
}

/** The entries of a work list document, or why the document cannot be used at
 * all: not JSON, not exactly `version` 1 and `awaiting`, too many entries, or
 * two entries for one account, site name or sign-up key. A fault in a single entry is not a fault of the
 * document: that entry fails alone. */
export function parseWorkList(text: string): { entries: WorkEntry[] } | { problem: string } {
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    return { problem: 'the work list is not JSON' };
  }
  if (typeof document !== 'object' || document === null || Array.isArray(document)) {
    return { problem: 'the work list is not an object' };
  }
  const record = document as Record<string, unknown>;
  if (Object.keys(record).sort().join(',') !== 'awaiting,version' || record['version'] !== 1) {
    return { problem: 'the work list must be exactly {"version":1,"awaiting":[...]}' };
  }
  const awaiting = record['awaiting'];
  if (!Array.isArray(awaiting)) return { problem: 'awaiting is not a list' };
  if (awaiting.length > MAX_ENTRIES) {
    return { problem: `awaiting holds more than ${MAX_ENTRIES} entries` };
  }
  // One account, one site name and one sign-up key each appear once: two
  // entries that share any of them are two claims on one organisation.
  const seen = {
    accountId: new Set<string>(),
    siteName: new Set<string>(),
    signupKey: new Set<string>(),
  };
  const names = {
    accountId: 'an account appears twice in the work list',
    siteName: 'a site name appears twice in the work list',
    signupKey: 'a sign-up key appears twice in the work list',
  } as const;
  for (const entry of awaiting as unknown[]) {
    if (typeof entry !== 'object' || entry === null) continue;
    for (const field of ['accountId', 'siteName', 'signupKey'] as const) {
      const value = (entry as Record<string, unknown>)[field];
      if (typeof value !== 'string') continue;
      if (seen[field].has(value)) return { problem: names[field] };
      seen[field].add(value);
    }
  }
  return { entries: (awaiting as unknown[]).map((value, index) => ({ line: index + 1, value })) };
}

/** The results document: one entry per account, in list order, with the
 * organisation id or a fixed code and nothing else. An entry with no usable
 * account id has nowhere to be filed and is left out; the caller counts it. */
export function resultsDocument(results: readonly AttachResult[]): string {
  const entries = results.flatMap((result) => {
    if (result.accountId === null) return [];
    return [
      result.ok
        ? {
            accountId: result.accountId,
            outcome: 'attached',
            organisationId: result.organisationId,
          }
        : { accountId: result.accountId, outcome: 'failed', code: result.code },
    ];
  });
  return `${JSON.stringify({ version: 1, results: entries })}\n`;
}

/** Exit status: 0 when every entry is attached, 1 when any failed, 2 when the
 * command would not start. No results file is written in the last case. */
export async function runAttach(io: AttachIo): Promise<number> {
  const databaseNames = databaseVariables(io.env);
  if (databaseNames.length > 0) {
    io.stderr(
      `refusing to start: ${databaseNames.join(', ')} is set, and this command holds no database login\n`
    );
    return 2;
  }
  const url = io.env['ZITADEL_URL'];
  const tokenFile = io.env['ZITADEL_TOKEN_FILE'];
  const awaitingFile = io.env['IDENTITY_AWAITING_FILE'];
  const resultsFile = io.env['IDENTITY_RESULTS_FILE'];
  if (io.argv.length > 0 || !url || !tokenFile || !awaitingFile || !resultsFile) {
    io.stderr(USAGE);
    return 2;
  }
  const template = io.env['ZITADEL_INVITE_URL_TEMPLATE'];
  if (template !== undefined && template !== '') {
    const problem = inviteTemplateProblem(template);
    if (problem) {
      io.stderr(`${problem}\n`);
      return 2;
    }
  }
  const text = io.readText(awaitingFile);
  if (Buffer.byteLength(text, 'utf8') > MAX_WORKLIST_BYTES) {
    io.stderr('the work list is larger than 1 MiB\n');
    return 2;
  }
  const list = parseWorkList(text);
  if ('problem' in list) {
    io.stderr(`${list.problem}\n`);
    return 2;
  }
  const client = io.client({ baseUrl: url, token: () => io.readText(tokenFile).trim() });
  const results = await attachAll(client, list.entries, {
    ...(template !== undefined && template !== '' ? { inviteUrlTemplate: template } : {}),
  });
  io.writeFileAtomic(resultsFile, resultsDocument(results));
  const failed = results.filter((r) => !r.ok).length;
  const unfiled = results.filter((r) => r.accountId === null).length;
  io.stderr(
    `${results.length - failed} attached, ${failed} failed` +
      (unfiled > 0 ? `, ${unfiled} with no usable account id and no result\n` : '\n')
  );
  return failed === 0 ? 0 : 1;
}
