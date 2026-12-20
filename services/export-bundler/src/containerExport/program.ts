/**
 * Runs inside the demo's own container, with no login. It reads the tenant's
 * database through Ghost's own connection module and Ghost's own content
 * exporter, and prints one JSON envelope on standard output.
 *
 * The host sends this compiled file to `node` on standard input:
 *   docker exec -i <container> node --input-type=module - --container-export
 * Without `--container-export` the module only exports its functions, so the
 * unit tests can import it. The program only reads: it writes nothing, starts
 * nothing and prints no key or secret. Ghost's paths are fixed by the image
 * (`/var/lib/ghost/current`), as in `adapters/sso/scripts/provision-owner.mjs`.
 */
import { createRequire } from 'node:module';

export const GHOST_ROOT = '/var/lib/ghost/current';
const requireGhost = createRequire(`${GHOST_ROOT}/package.json`);

/** Ghost's members CSV columns, in Ghost's own order (members/import-export/export/exporter.js). */
export const MEMBERS_CSV_HEADER = [
  'id',
  'email',
  'name',
  'note',
  'subscribed_to_emails',
  'complimentary_plan',
  'stripe_customer_id',
  'created_at',
  'deleted_at',
  'labels',
  'tiers',
  'gift_id',
] as const;

export interface MemberTier {
  readonly member_id: string;
  readonly slug: string;
  readonly name: string;
}

export interface MemberRow {
  readonly id: string;
  readonly email: string;
  readonly name: string | null;
  readonly note: string | null;
  readonly status: string;
  readonly email_disabled: number | boolean;
  readonly created_at: string | Date;
  readonly stripe_customer_id: string | null;
  /** True when the member is on at least one newsletter (a row in members_newsletters). */
  readonly subscribed: boolean;
  /** The ids of the newsletters the member is on. Empty for a suppressed member. */
  readonly newsletters: readonly string[];
  /** Bounced or complained: carried as a member, on no newsletter, counted in the report. */
  readonly suppressed: boolean;
  readonly labels: readonly string[];
  readonly tiers: readonly MemberTier[];
}

/**
 * A demo that holds something the import format cannot carry, or that must not be exported at all.
 * The reason is a fixed code, named in the refusal; nothing is dropped or defaulted.
 */
export class ContainerExportRefusedError extends Error {
  constructor(readonly reason: string) {
    super(`refused: ${reason}`);
    this.name = 'ContainerExportRefusedError';
  }
}

/** The demo the container is, as the container itself says so (its environment). */
export interface ContainerIdentity {
  readonly slug: string;
  readonly demoId: string;
}

/** What the host gives the program: the demo, promotion, attempt and the one key it encrypts to. */
export interface Gate {
  readonly slug: string;
  readonly demoId: string;
  readonly promotionId: string;
  readonly attemptId: string;
  readonly recipient: string;
}

/** The gate's fields. Defined once in approval.ts; a test holds this list equal to it. */
export const GATE_KEYS = ['slug', 'demoId', 'promotionId', 'attemptId', 'recipient'] as const;
const SLUG_PATTERN = /^demo-[0-9]{1,2}$/;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const RECIPIENT_PATTERN = /^age1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}$/;

/** The container's identity from its environment. Refused by name when either value is absent. */
export function identityFromEnv(
  env: Readonly<Record<string, string | undefined>>
): ContainerIdentity {
  const slug = env.BRANCHLEFT_DEMO_SLUG ?? '';
  const demoId = env.BRANCHLEFT_DEMO_ID ?? '';
  if (slug.trim() === '' || demoId.trim() === '')
    throw new ContainerExportRefusedError('no-container-identity');
  return { slug, demoId };
}

/**
 * The gate the host passed in, checked before anything is read. Refused: a gate that is not exactly
 * the five fields (`bad-gate`), a blank field (`blank-gate-field`), a malformed one (`bad-gate-field`),
 * or a demo that is not this container (`foreign-demo`). The recipient is one well-formed age key.
 */
export function checkGate(value: unknown, identity: ContainerIdentity): Gate {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new ContainerExportRefusedError('bad-gate');
  const fields = value as Record<string, unknown>;
  const keys = Object.keys(fields).sort();
  if (keys.join(',') !== [...GATE_KEYS].sort().join(','))
    throw new ContainerExportRefusedError('bad-gate');
  for (const key of GATE_KEYS) {
    const field = fields[key];
    if (typeof field !== 'string') throw new ContainerExportRefusedError('bad-gate-field');
    if (field.trim() === '') throw new ContainerExportRefusedError('blank-gate-field');
  }
  const gate = fields as unknown as Gate;
  if (!SLUG_PATTERN.test(gate.slug)) throw new ContainerExportRefusedError('bad-gate-field');
  if (
    !ID_PATTERN.test(gate.demoId) ||
    !ID_PATTERN.test(gate.promotionId) ||
    !ID_PATTERN.test(gate.attemptId)
  )
    throw new ContainerExportRefusedError('bad-gate-field');
  if (!RECIPIENT_PATTERN.test(gate.recipient))
    throw new ContainerExportRefusedError('bad-gate-field');
  if (gate.slug !== identity.slug || gate.demoId !== identity.demoId)
    throw new ContainerExportRefusedError('foreign-demo');
  return gate;
}

/** One JSON document on stdout: every part the host needs, with its counts. */
export interface MembersReport {
  readonly read: number;
  readonly carried: number;
  readonly suppressed: number;
  readonly leftOut: number;
}

/** The report counts must add up: every member read is carried or left out on purpose. */
export function membersReportOf(
  rows: readonly MemberRow[],
  read: number,
  leftOut = 0
): MembersReport {
  return {
    read,
    carried: rows.length,
    suppressed: rows.filter((r) => r.suppressed).length,
    leftOut,
  };
}

export interface ContainerEnvelope {
  readonly contentJson: string;
  readonly membersCsv: string;
  readonly membersJson: string;
  readonly membersTotal: number;
  /** The members report: read, carried, suppressed (carried, on no newsletter), and left out on purpose. */
  readonly membersReport: MembersReport;
  readonly commentsJson: string;
  readonly commentsTotal: number;
  readonly commentReportsJson: string;
  readonly commentReportsTotal: number;
  readonly postAnalyticsCsv: string;
}

export interface Knex {
  (table: string): any;
  destroy(): Promise<void>;
}

/** The tenant's database, through Ghost's own connection module. */
export function ghostKnex(): Knex {
  return requireGhost(`${GHOST_ROOT}/core/server/data/db/connection.js`) as Knex;
}

/** Ghost's own "Content & settings" export (`db.exportContent`), run in this process. */
export async function ghostContentJson(): Promise<string> {
  const doExport = requireGhost(
    `${GHOST_ROOT}/core/server/data/exporter/exporter.js`
  ) as () => Promise<unknown>;
  // The admin route wraps the export as { db: [ ... ] }; the bundle reads it in that shape.
  return JSON.stringify({ db: [await doExport()] });
}

/** One CSV cell, quoted only when it must be. */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** Ghost's members CSV: the columns Ghost's own export writes, one row per member. */
export function membersCsvOf(members: readonly MemberRow[]): string {
  const lines = [MEMBERS_CSV_HEADER.join(',')];
  for (const m of members) {
    const cells: Record<(typeof MEMBERS_CSV_HEADER)[number], unknown> = {
      id: m.id,
      email: m.email,
      name: m.name,
      note: m.note,
      subscribed_to_emails: m.subscribed ? 'true' : 'false',
      complimentary_plan: m.status === 'comped' ? 'true' : '',
      stripe_customer_id: m.stripe_customer_id,
      created_at: new Date(m.created_at).toISOString(),
      deleted_at: '',
      labels: m.labels.join(','),
      tiers: m.tiers.map((t) => t.name).join(','),
      gift_id: '',
    };
    lines.push(MEMBERS_CSV_HEADER.map((column) => csvCell(cells[column])).join(','));
  }
  return `${lines.join('\n')}\n`;
}

/** The members list the bundle reads for tiers and emails: Ghost's members API shape, reduced. */
export function membersJsonOf(members: readonly MemberRow[]): string {
  return JSON.stringify({
    members: members.map((m) => ({
      id: m.id,
      email: m.email,
      name: m.name,
      note: m.note,
      status: m.status,
      subscribed: m.subscribed,
      // One entry per newsletter the member is on; each is set by its newsletter's id on the new site.
      subscriptions: m.newsletters.map((newsletter) => ({
        status: 'active',
        newsletter: { id: newsletter },
      })),
      labels: m.labels.map((name) => ({ name })),
      tiers: m.tiers.map((t) => ({ slug: t.slug, name: t.name })),
      stripe_customer_id: m.stripe_customer_id,
      created_at: new Date(m.created_at).toISOString(),
    })),
  });
}

/**
 * Every member, with its labels, tiers and newsletter state, read in full. A member who is suppressed
 * (bounced or complained) is carried on no newsletter. Refuses, by name, what cannot be carried:
 * redeemed gifts, custom field values, and any Stripe customer (a demo cannot connect Stripe).
 */
export async function readMembers(knex: Knex): Promise<{ rows: MemberRow[]; total: number }> {
  const gifts = (await knex('gifts').where('status', 'redeemed').count({ count: '*' })) as {
    count: number | string;
  }[];
  if (Number(gifts[0]?.count ?? 0) > 0)
    throw new ContainerExportRefusedError('redeemed-gifts-not-carried');
  const fields = (await knex('members_metafield_values').count({ count: '*' })) as {
    count: number | string;
  }[];
  if (Number(fields[0]?.count ?? 0) > 0)
    throw new ContainerExportRefusedError('custom-fields-not-carried');
  const stripe = (await knex('members_stripe_customers').count({ count: '*' })) as {
    count: number | string;
  }[];
  if (Number(stripe[0]?.count ?? 0) > 0)
    throw new ContainerExportRefusedError('stripe-not-possible-on-demo');

  const members = (await knex('members').select(
    'id',
    'email',
    'name',
    'note',
    'status',
    'email_disabled',
    'created_at'
  )) as Omit<MemberRow, 'labels' | 'tiers' | 'stripe_customer_id' | 'subscribed'>[];
  const [{ count }] = await knex('members').count({ count: '*' });
  const subscriptions = (await knex('members_newsletters').select(
    'member_id',
    'newsletter_id'
  )) as { member_id: string; newsletter_id: string }[];
  const newslettersBy = new Map<string, string[]>();
  for (const s of subscriptions)
    newslettersBy.set(s.member_id, [...(newslettersBy.get(s.member_id) ?? []), s.newsletter_id]);
  const labels = (await knex('members_labels as ml')
    .join('labels as l', 'l.id', 'ml.label_id')
    .select('ml.member_id', 'l.name')) as { member_id: string; name: string }[];
  const tiers = (await knex('members_products as mp')
    .join('products as p', 'p.id', 'mp.product_id')
    .select('mp.member_id', 'p.slug', 'p.name')) as MemberTier[];
  const labelsBy = new Map<string, string[]>();
  for (const l of labels) labelsBy.set(l.member_id, [...(labelsBy.get(l.member_id) ?? []), l.name]);
  const tiersBy = new Map<string, MemberTier[]>();
  for (const t of tiers) tiersBy.set(t.member_id, [...(tiersBy.get(t.member_id) ?? []), t]);
  const rows: MemberRow[] = [];
  for (const m of members) {
    const suppressed = Number(m.email_disabled) === 1;
    const newsletterIds = suppressed ? [] : (newslettersBy.get(m.id) ?? []);
    rows.push({
      ...m,
      subscribed: newsletterIds.length > 0,
      newsletters: newsletterIds,
      suppressed,
      stripe_customer_id: null,
      labels: labelsBy.get(m.id) ?? [],
      tiers: tiersBy.get(m.id) ?? [],
    });
  }
  return { rows, total: Number(count) };
}

/** Every value the host needs, read once through one connection. */
export async function readEnvelope(knex: Knex): Promise<ContainerEnvelope> {
  const contentJson = await ghostContentJson();
  const members = await readMembers(knex);
  const comments = (await knex('comments')
    .whereNot('status', 'deleted')
    .select('id', 'post_id', 'member_id', 'parent_id', 'html', 'status', 'created_at')) as Record<
    string,
    unknown
  >[];
  const [{ count: commentsTotal }] = await knex('comments')
    .whereNot('status', 'deleted')
    .count({ count: '*' });
  const reports = (await knex('comment_reports').select(
    'id',
    'comment_id',
    'member_id',
    'created_at'
  )) as Record<string, unknown>[];
  const [{ count: reportsTotal }] = await knex('comment_reports').count({ count: '*' });
  // Ghost's comment list carries each comment's report count; the bundle checks reports against it.
  const reportCounts = new Map<string, number>();
  for (const r of reports)
    reportCounts.set(String(r.comment_id), (reportCounts.get(String(r.comment_id)) ?? 0) + 1);
  for (const c of comments) c.count = { likes: 0, reports: reportCounts.get(String(c.id)) ?? 0 };
  const posts = (await knex('posts').select('id', 'slug', 'title', 'type', 'status')) as Record<
    string,
    unknown
  >[];
  return {
    contentJson,
    membersCsv: membersCsvOf(members.rows),
    membersJson: membersJsonOf(members.rows),
    membersTotal: members.total,
    membersReport: membersReportOf(members.rows, members.total),
    commentsJson: JSON.stringify({ comments }),
    commentsTotal: Number(commentsTotal),
    commentReportsJson: JSON.stringify({ reports }),
    commentReportsTotal: Number(reportsTotal),
    postAnalyticsCsv:
      [
        ['post_id', 'slug', 'title', 'type', 'status'].join(','),
        ...posts.map((p) => [p.id, p.slug, p.title, p.type, p.status].map(csvCell).join(',')),
      ].join('\n') + '\n',
  };
}

/** The gate from the argument list: `--gate <base64 JSON>`. Anything else is a refusal. */
export function gateFromArgv(argv: readonly string[]): unknown {
  const at = argv.indexOf('--gate');
  const encoded = at === -1 ? undefined : argv[at + 1];
  if (encoded === undefined) throw new ContainerExportRefusedError('no-gate');
  try {
    return JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
  } catch {
    throw new ContainerExportRefusedError('bad-gate');
  }
}

async function main(): Promise<void> {
  // The gate is checked against the container's own identity before the database is opened.
  checkGate(gateFromArgv(process.argv), identityFromEnv(process.env));
  const knex = ghostKnex();
  try {
    process.stdout.write(JSON.stringify(await readEnvelope(knex)));
  } finally {
    await knex.destroy();
  }
}

if (process.argv.includes('--container-export')) {
  main().catch((err: unknown) => {
    if (err instanceof ContainerExportRefusedError) {
      process.stderr.write(`${err.message}\n`);
      process.exitCode = 2;
      return;
    }
    process.stderr.write(`container export failed: ${err instanceof Error ? err.name : 'error'}\n`);
    process.exitCode = 1;
  });
}
