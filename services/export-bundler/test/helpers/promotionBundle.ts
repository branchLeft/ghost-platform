import { createHash } from 'node:crypto';
import { buildTar, type ArchiveFile } from '../../src/archive.js';
import type { ContentCounts } from '../../src/bundleReader.js';
import { parseCsv } from '../../src/bundleReader.js';
import type { DestinationMember, PromotionImportTarget } from '../../src/promotionImport.js';

/** A member as the source's members CSV states them (#1526's columns). */
export interface MemberFixture {
  readonly email: string;
  /** Tier names. A paid member's tier is not carried, so tiers come with `comped`. */
  readonly tiers?: readonly string[];
  readonly comped?: boolean;
  /** False for a member suppressed or unsubscribed in the source. */
  readonly subscribed?: boolean;
  /** The source newsletter ids this member is on (each an entry of `newsletters`). */
  readonly newsletters?: readonly string[];
}

/** A newsletter as the source's content export states it. */
export interface NewsletterFixture {
  readonly id: string;
  readonly slug: string;
}

/** A carried media file: its path under `content/`, e.g. `media/2026/11/clip.mp4`. */
export interface MediaFixture {
  readonly rel: string;
  readonly data: Buffer;
}

export interface BundleOptions {
  readonly posts?: number;
  readonly pages?: number;
  readonly members?: readonly MemberFixture[];
  /** Replaces or removes entries (a `null` removes) after the bundle is assembled. */
  readonly override?: Readonly<Record<string, string | Buffer | null>>;
  readonly manifestMembers?: Record<string, unknown>;
  /** The source's newsletters, as the content export lists them. */
  readonly newsletters?: readonly NewsletterFixture[];
  /** Carried media files: each is an archive entry and a listed carried file. */
  readonly media?: readonly MediaFixture[];
  /** Referenced files the source did not hold at export: the manifest names them. */
  readonly danglingReferences?: readonly string[];
}

export const SOURCE_MEMBERS: readonly MemberFixture[] = [
  { email: 'member-one@example.test', tiers: ['TIER_SLUG_PAID'], comped: true },
  { email: 'member-two@example.test', tiers: [] },
  { email: 'member-three@example.test', tiers: ['TIER_SLUG_PAID'], comped: true },
];

function csvField(value: string): string {
  return /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

export function bundleFiles(options: BundleOptions = {}): ArchiveFile[] {
  const posts = options.posts ?? 4;
  const pages = options.pages ?? 2;
  const members = options.members ?? SOURCE_MEMBERS;
  const rows = [
    ...Array.from({ length: posts }, (_, i) => ({
      id: `p${i}`,
      type: 'post',
      title: `TITLE_${i}`,
    })),
    ...Array.from({ length: pages }, (_, i) => ({ id: `g${i}`, type: 'page', title: `PAGE_${i}` })),
  ];
  const memberRows = members.map((m, i) => ({
    id: `m${i}`,
    email: m.email,
    name: `NAME, "${i}"\nLINE`,
    tiers: (m.tiers ?? []).map((slug) => ({ slug })),
    subscriptions: (m.subscribed === false ? [] : (m.newsletters ?? [])).map((newsletter) => ({
      status: 'active',
      newsletter: { id: newsletter },
    })),
  }));
  // The source's members CSV, in #1526's columns.
  const csv = [
    'id,email,name,note,subscribed_to_emails,complimentary_plan,labels,tiers',
    ...memberRows.map((m, i) => {
      const fixture = members[i]!;
      return [
        m.id,
        m.email,
        m.name,
        '',
        fixture.subscribed === false ? 'false' : 'true',
        fixture.comped === true ? 'true' : '',
        '',
        (fixture.tiers ?? []).join(','),
      ]
        .map(csvField)
        .join(',');
    }),
  ].join('\n');
  const mediaListed = (options.media ?? []).map((file) => ({
    path: `content/${file.rel}`,
    size: file.data.length,
    sha256: createHash('sha256').update(file.data).digest('hex'),
    status: 'carried',
  }));
  const manifest = {
    complete: true,
    mediaFiles: {
      files: mediaListed,
      danglingReferences: options.danglingReferences ?? [],
    },
    extensions: [
      {
        name: 'members_and_subscriptions',
        status: 'complete',
        expected: members.length,
        present: members.length,
        notes: [],
        info: [],
        ...options.manifestMembers,
      },
    ],
  };
  const entries: Record<string, string | Buffer | null> = {
    'content_and_settings.json': JSON.stringify({
      db: [{ meta: {}, data: { posts: rows, newsletters: options.newsletters ?? [] } }],
    }),
    ...Object.fromEntries((options.media ?? []).map((file) => [`content/${file.rel}`, file.data])),
    'post_analytics.csv': 'post_id,visits\n',
    'members.json': JSON.stringify({ members: memberRows }),
    'members.csv': csv + '\n',
    'manifest.json': JSON.stringify(manifest),
    ...options.override,
  };
  return Object.entries(entries).flatMap(([name, data]) => (data === null ? [] : [{ name, data }]));
}

export function bundleTar(options: BundleOptions = {}): Buffer {
  return buildTar(bundleFiles(options), 1_700_000_000);
}

export interface FakeTargetOptions {
  readonly initial?: ContentCounts;
  /** Leaves the content import doing nothing, as a broken step would. */
  readonly dropContent?: boolean;
  readonly dropMembers?: boolean;
  readonly failContent?: boolean;
  readonly failCount?: boolean;
  /** Members arrive without their tiers, as Ghost's CSV import may. */
  readonly loseTiers?: boolean;
  /** The destination's tier assignment by email, for members it already holds. */
  readonly sourceTiers?: Readonly<Record<string, readonly string[]>>;
}

/**
 * A stand-in for the destination Ghost that does what Ghost's two imports do
 * to its row counts: the content import adds the file's posts and pages, the
 * members import adds one member per CSV record.
 */
export class FakeTarget implements PromotionImportTarget {
  posts: number;
  pages: number;
  readonly members = new Map<string, string[]>();
  readonly calls: string[] = [];

  constructor(private readonly options: FakeTargetOptions = {}) {
    this.posts = options.initial?.posts ?? 1;
    this.pages = options.initial?.pages ?? 0;
    for (let i = 0; i < (options.initial?.members ?? 0); i += 1) {
      this.members.set(`existing-${i}@example.test`, []);
    }
  }

  count(): Promise<ContentCounts> {
    this.calls.push('count');
    if (this.options.failCount) return Promise.reject(new Error('count refused'));
    return Promise.resolve({ posts: this.posts, pages: this.pages, members: this.members.size });
  }

  importContent(bytes: Buffer): Promise<void> {
    this.calls.push('importContent');
    if (this.options.failContent) return Promise.reject(new Error('import answered 500'));
    if (this.options.dropContent) return Promise.resolve();
    const rows = (
      JSON.parse(bytes.toString('utf8')) as { db: { data: { posts: { type: string }[] } }[] }
    ).db[0]!.data.posts;
    this.pages += rows.filter((r) => r.type === 'page').length;
    this.posts += rows.filter((r) => r.type !== 'page').length;
    return Promise.resolve();
  }

  importMembersCsv(bytes: Buffer): Promise<void> {
    this.calls.push('importMembersCsv');
    if (this.options.dropMembers) return Promise.resolve();
    const [header, ...records] = parseCsv(bytes.toString('utf8'));
    const column = header!.indexOf('email');
    for (const record of records) {
      const email = record[column]!.toLowerCase();
      this.members.set(
        email,
        this.options.loseTiers ? [] : [...(this.options.sourceTiers?.[email] ?? [])]
      );
    }
    return Promise.resolve();
  }

  listMembers(): Promise<readonly DestinationMember[]> {
    this.calls.push('listMembers');
    return Promise.resolve([...this.members].map(([email, tierSlugs]) => ({ email, tierSlugs })));
  }
}

export const SOURCE_TIERS: Readonly<Record<string, readonly string[]>> = {
  'member-one@example.test': ['TIER_SLUG_PAID'],
  'member-three@example.test': ['TIER_SLUG_PAID'],
};
