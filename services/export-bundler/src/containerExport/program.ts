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
  readonly labels: readonly string[];
  readonly tiers: readonly MemberTier[];
}

/** One JSON document on stdout: every part the host needs, with its counts. */
export interface ContainerEnvelope {
  readonly contentJson: string;
  readonly membersCsv: string;
  readonly membersJson: string;
  readonly membersTotal: number;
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
  const doExport = requireGhost(`${GHOST_ROOT}/core/server/data/exporter/exporter.js`) as () => Promise<unknown>;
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
      subscribed_to_emails: Number(m.email_disabled) === 1 ? 'false' : 'true',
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
      subscribed: Number(m.email_disabled) !== 1,
      labels: m.labels.map((name) => ({ name })),
      tiers: m.tiers.map((t) => ({ slug: t.slug, name: t.name })),
      stripe_customer_id: m.stripe_customer_id,
      created_at: new Date(m.created_at).toISOString(),
    })),
  });
}

/** Every member, with its labels and tiers, read in full: one query per relation. */
export async function readMembers(knex: Knex): Promise<{ rows: MemberRow[]; total: number }> {
  const members = (await knex('members').select(
    'id',
    'email',
    'name',
    'note',
    'status',
    'email_disabled',
    'created_at'
  )) as Omit<MemberRow, 'labels' | 'tiers' | 'stripe_customer_id'>[];
  // Ghost keeps a Stripe customer in its own table, one per member at most in practice.
  const stripe = (await knex('members_stripe_customers').select('member_id', 'customer_id')) as {
    member_id: string;
    customer_id: string;
  }[];
  const stripeBy = new Map<string, string>();
  for (const s of stripe) if (!stripeBy.has(s.member_id)) stripeBy.set(s.member_id, s.customer_id);
  const [{ count }] = await knex('members').count({ count: '*' });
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
  const rows: MemberRow[] = members.map((m) => ({
    ...m,
    stripe_customer_id: stripeBy.get(m.id) ?? null,
    labels: labelsBy.get(m.id) ?? [],
    tiers: tiersBy.get(m.id) ?? [],
  }));
  return { rows, total: Number(count) };
}

/** Every value the host needs, read once through one connection. */
export async function readEnvelope(knex: Knex): Promise<ContainerEnvelope> {
  const contentJson = await ghostContentJson();
  const members = await readMembers(knex);
  const comments = (await knex('comments').select(
    'id',
    'post_id',
    'member_id',
    'parent_id',
    'html',
    'status',
    'created_at'
  )) as Record<string, unknown>[];
  const [{ count: commentsTotal }] = await knex('comments').count({ count: '*' });
  const reports = (await knex('comment_reports').select(
    'id',
    'comment_id',
    'member_id',
    'created_at'
  )) as Record<string, unknown>[];
  const [{ count: reportsTotal }] = await knex('comment_reports').count({ count: '*' });
  const posts = (await knex('posts').select('id', 'slug', 'title', 'type', 'status')) as Record<
    string,
    unknown
  >[];
  return {
    contentJson,
    membersCsv: membersCsvOf(members.rows),
    membersJson: membersJsonOf(members.rows),
    membersTotal: members.total,
    commentsJson: JSON.stringify({ comments }),
    commentsTotal: Number(commentsTotal),
    commentReportsJson: JSON.stringify({ reports }),
    commentReportsTotal: Number(reportsTotal),
    postAnalyticsCsv: [
      ['post_id', 'slug', 'title', 'type', 'status'].join(','),
      ...posts.map((p) => [p.id, p.slug, p.title, p.type, p.status].map(csvCell).join(',')),
    ].join('\n') + '\n',
  };
}

async function main(): Promise<void> {
  const knex = ghostKnex();
  try {
    process.stdout.write(JSON.stringify(await readEnvelope(knex)));
  } finally {
    await knex.destroy();
  }
}

if (process.argv.includes('--container-export')) {
  main().catch((err: unknown) => {
    process.stderr.write(`container export failed: ${err instanceof Error ? err.name : 'error'}\n`);
    process.exitCode = 1;
  });
}
