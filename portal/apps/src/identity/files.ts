import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';

// The two files between the programs that touch the portal database and the identity command that
// holds the identity credential. Neither side holds the other's secret; these files are all they
// share (see README.md in this folder). Both are one JSON object, written whole, version 1.

export const FORMAT_VERSION = 1;
/** The most entries either file holds: the database's batch, and the command's own bound. */
export const MAX_ENTRIES = 100;

/** The reasons the identity command gives for an entry it did not attach. Nothing else is written for one. */
export const FAILURE_CODES = [
  'INVALID_ITEM',
  'INSTANCE_NOT_READY',
  'NO_MATCH',
  'AMBIGUOUS_MATCH',
  'ADDRESS_NOT_VERIFIED',
  'PERSON_NOT_ACTIVE',
  'SIGNUP_ALREADY_ATTACHED',
  'ORG_DRIFT',
  'GRANT_DRIFT',
  'USER_DRIFT',
  'USERNAME_TAKEN',
  'IDENTITY_SERVICE_ERROR',
  'INTERNAL_ERROR',
] as const;
export type FailureCode = (typeof FAILURE_CODES)[number];

/** One sign-up waiting for an organisation, as the work list holds it. */
export interface AwaitingEntry {
  readonly accountId: string;
  readonly siteName: string;
  readonly signupKey: string;
}

/** One entry of the results file. */
export type ResultEntry =
  | { readonly accountId: string; readonly outcome: 'attached'; readonly organisationId: string }
  | { readonly accountId: string; readonly outcome: 'failed'; readonly code: FailureCode };

/** The results file was not in the agreed format. Carries the position and rule, never a value. */
export class ResultsFormatError extends Error {
  constructor(readonly rule: string) {
    super(`the results file is not in the agreed format: ${rule}`);
    this.name = 'ResultsFormatError';
  }
}

const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The same rule the database applies to an organisation id; also never `pending:` or `none:`. */
export const ORGANISATION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const SIGNUP_KEY = /^[0-9a-f]{64}$/;
const SITE_NAME = /^[a-z][a-z0-9-]{1,24}[a-z0-9]$/;

/** The work list as the file holds it: JSON, a trailing newline, entries in the order given. */
export function serialiseAwaiting(entries: readonly AwaitingEntry[]): string {
  if (entries.length > MAX_ENTRIES) throw new RangeError('the work list is longer than a batch');
  const awaiting = entries.map((entry) => {
    if (
      !ACCOUNT_ID.test(entry.accountId) ||
      !SITE_NAME.test(entry.siteName) ||
      !SIGNUP_KEY.test(entry.signupKey)
    ) {
      throw new RangeError('a work list entry is not in the agreed format');
    }
    return { accountId: entry.accountId, siteName: entry.siteName, signupKey: entry.signupKey };
  });
  return `${JSON.stringify({ version: FORMAT_VERSION, awaiting }, null, 2)}\n`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function exactKeys(record: Record<string, unknown>, keys: readonly string[], rule: string): void {
  const have = Object.keys(record).sort().join(',');
  if (have !== [...keys].sort().join(',')) throw new ResultsFormatError(rule);
}

/**
 * Reads the results file strictly: version 1, a list of at most 100 entries, one per account, each
 * either attached with a plain organisation id or failed with one of the fixed codes, and no other
 * key anywhere. Anything else is refused whole, so nothing of a malformed file is acted on.
 *
 * @throws ResultsFormatError
 */
export function parseResults(text: string): readonly ResultEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ResultsFormatError('not JSON');
  }
  if (!isRecord(parsed)) throw new ResultsFormatError('not an object');
  exactKeys(parsed, ['version', 'results'], 'top-level keys');
  if (parsed['version'] !== FORMAT_VERSION) throw new ResultsFormatError('version');
  const list = parsed['results'];
  if (!Array.isArray(list)) throw new ResultsFormatError('results is not a list');
  if (list.length > MAX_ENTRIES) throw new ResultsFormatError('too many entries');
  const seen = new Set<string>();
  return list.map((item: unknown, index) => {
    if (!isRecord(item)) throw new ResultsFormatError(`entry ${index} is not an object`);
    const accountId = item['accountId'];
    if (typeof accountId !== 'string' || !ACCOUNT_ID.test(accountId)) {
      throw new ResultsFormatError(`entry ${index} account`);
    }
    if (seen.has(accountId)) throw new ResultsFormatError(`entry ${index} repeats an account`);
    seen.add(accountId);
    if (item['outcome'] === 'attached') {
      exactKeys(item, ['accountId', 'outcome', 'organisationId'], `entry ${index} keys`);
      const organisationId = item['organisationId'];
      if (typeof organisationId !== 'string' || !ORGANISATION_ID.test(organisationId)) {
        throw new ResultsFormatError(`entry ${index} organisation`);
      }
      return { accountId, outcome: 'attached' as const, organisationId };
    }
    if (item['outcome'] === 'failed') {
      exactKeys(item, ['accountId', 'outcome', 'code'], `entry ${index} keys`);
      const code = item['code'];
      if (typeof code !== 'string' || !(FAILURE_CODES as readonly string[]).includes(code)) {
        throw new ResultsFormatError(`entry ${index} code`);
      }
      return { accountId, outcome: 'failed' as const, code: code as FailureCode };
    }
    throw new ResultsFormatError(`entry ${index} outcome`);
  });
}

/**
 * Writes a file whole: a temporary file in the same folder, mode 0600, flushed, then renamed over
 * the name, so a reader sees the old file or the new one and never half of either.
 */
export function writeWhole(path: string, text: string): void {
  const folder = dirname(path);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const temporary = join(folder, `.${randomBytes(8).toString('hex')}.tmp`);
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    unlinkSync(temporary);
    throw error;
  }
  closeSync(fd);
  renameSync(temporary, path);
}
