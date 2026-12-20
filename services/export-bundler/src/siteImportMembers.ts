/**
 * Members, carried exactly. The bundle's members CSV is Ghost's export dialect (the columns
 * #1526 writes). Ghost's import reads a different dialect: `subscribed`, `complimentary_plan`
 * and `import_tier`. This module translates the one into the other, records what every member
 * must look like afterwards, and lets the runner compare that with the database.
 *
 * What the import cannot carry is refused by name, before anything is written:
 *   - a paid member (a tier without complimentary status): Ghost needs a Stripe customer for it;
 *   - a member on more than one tier: Ghost's import takes one tier per member.
 *
 * Suppressed members (`subscribed_to_emails` false: bounced, complained, or unsubscribed) are
 * imported unsubscribed, so they are not mailable, and are counted in the report.
 */
import { parseCsv } from './bundleReader.js';
import { SiteImportError } from './siteImportGuard.js';

/** The columns the import reads from the source's members CSV. The others are optional. */
const REQUIRED_SOURCE_COLUMNS = [
  'email',
  'subscribed_to_emails',
  'complimentary_plan',
  'tiers',
] as const;

const IMPORT_COLUMNS = [
  'email',
  'name',
  'note',
  'subscribed',
  'complimentary_plan',
  'import_tier',
  'labels',
  'created_at',
] as const;

/** One member as the import must leave them. */
export interface MemberExpectation {
  readonly email: string;
  readonly comped: boolean;
  /** The tier by name, or null when the member carries none. */
  readonly tier: string | null;
  readonly subscribed: boolean;
}

export interface ImportMembers {
  /** Ghost's import CSV: one row per member, in the import dialect. */
  readonly csv: Buffer;
  readonly expected: readonly MemberExpectation[];
  /** Members imported unsubscribed, so not mailable. */
  readonly unmailable: number;
}

/** A member as the site's database holds them after the import. */
export interface ActualMember {
  readonly email: string;
  readonly comped: boolean;
  readonly tiers: readonly string[];
  readonly subscribed: boolean;
}

function cell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/** Translates the source members CSV, refusing by name what the import cannot carry. */
export function importMembersFrom(membersCsv: Buffer): ImportMembers {
  const [header = [], ...records] = parseCsv(membersCsv.toString('utf8'));
  const column = new Map(header.map((name, index) => [name, index]));
  const missing = REQUIRED_SOURCE_COLUMNS.find((name) => !column.has(name));
  if (missing !== undefined) {
    throw new SiteImportError('import-members', `the members CSV has no ${missing} column`);
  }
  const read = (row: readonly string[], name: string): string => row[column.get(name) ?? -1] ?? '';

  const expected: MemberExpectation[] = [];
  const lines = [IMPORT_COLUMNS.join(',')];
  let unmailable = 0;
  for (const row of records) {
    const tiers = read(row, 'tiers')
      .split(',')
      .filter((tier) => tier !== '');
    const comped = read(row, 'complimentary_plan') === 'true';
    const subscribed = read(row, 'subscribed_to_emails') === 'true';
    if (tiers.length > 1) {
      throw new SiteImportError(
        'import-members',
        'a member is on more than one tier, and the import carries one'
      );
    }
    if (tiers.length === 1 && !comped) {
      throw new SiteImportError(
        'import-members',
        'a paid member cannot be carried by the import (it needs a payment customer)'
      );
    }
    const tier = tiers[0] ?? null;
    if (!subscribed) unmailable += 1;
    const email = read(row, 'email');
    expected.push({ email, comped, tier, subscribed });
    // Ghost reads any `subscribed` cell other than 'false' as subscribed, so write both values.
    lines.push(
      [
        email,
        read(row, 'name'),
        read(row, 'note'),
        subscribed ? 'true' : 'false',
        comped ? 'true' : '',
        tier ?? '',
        read(row, 'labels'),
        read(row, 'created_at'),
      ]
        .map(cell)
        .join(',')
    );
  }
  return {
    csv: Buffer.from(`${lines.join('\n')}\n`, 'utf8'),
    expected,
    unmailable,
  };
}

/**
 * The differences between what the import must leave and what the database holds, as short
 * phrases with counts. An empty list means every member arrived exactly as they left.
 */
export function membersNotCarried(
  expected: readonly MemberExpectation[],
  actual: readonly ActualMember[]
): string[] {
  const byEmail = new Map(actual.map((member) => [member.email, member]));
  let missing = 0;
  let comped = 0;
  let tier = 0;
  let subscribed = 0;
  const seen = new Set<string>();
  for (const want of expected) {
    seen.add(want.email);
    const got = byEmail.get(want.email);
    if (got === undefined) {
      missing += 1;
      continue;
    }
    if (got.comped !== want.comped) comped += 1;
    if (want.tier !== null && !got.tiers.includes(want.tier)) tier += 1;
    if (got.subscribed !== want.subscribed) subscribed += 1;
  }
  const extra = actual.filter((member) => !seen.has(member.email)).length;
  const parts: string[] = [];
  if (missing > 0) parts.push(`${String(missing)} missing`);
  if (extra > 0) parts.push(`${String(extra)} not in the bundle`);
  if (comped > 0) parts.push(`${String(comped)} complimentary status`);
  if (tier > 0) parts.push(`${String(tier)} tier`);
  if (subscribed > 0) parts.push(`${String(subscribed)} subscription`);
  return parts;
}
