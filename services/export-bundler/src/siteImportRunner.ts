/**
 * The promotion's import, run inside the new site's own container: one bundle goes into the site
 * through the site's own Ghost, once. It joins the pieces already built in this package, in the
 * order the guard requires:
 *
 *   state -> marker check -> marker write (exclusive, synced) -> upload the carried media through
 *   Ghost's upload routes -> rewrite the content -> Ghost's content import -> Ghost's members
 *   import -> read back through the database -> the final check (counts, read-back, addresses).
 *
 * Every effect is injected. This module never reads the migration key: the caller builds the
 * HTTP client from it and hands over only that client. A failure throws a SiteImportError naming
 * the step; the report carries counts and the upload map and nothing else.
 */
import { openBundle, parseCsv, readTar, readTarFile, type ContentCounts } from './bundleReader.js';
import { MEDIA_ENTRY_PREFIX } from './entryNames.js';
import { ScannerRefusedError, uploadPromotionMedia, type Uploader } from './promotionUpload.js';
import { referencedMedia } from './mediaTree.js';
import { rewriteExport } from './promotionRewrite.js';
import {
  importMembersFrom,
  membersNotCarried,
  type ActualMember,
  type ImportMembers,
} from './siteImportMembers.js';
import {
  newMarker,
  type ImportIdentity,
  type MarkerRecord,
  type SiteBaseline,
} from './siteImportMarker.js';
import {
  FRESH_SITE,
  reportFor,
  runSiteImportGuard,
  SiteImportError,
  type SiteState,
} from './siteImportGuard.js';

/** The site's own database, read through Ghost's connection. */
export interface SiteDatabase {
  siteState(): Promise<SiteState>;
  /** The id of the site's Owner. */
  ownerId(): Promise<string>;
  counts(): Promise<ContentCounts>;
  /** The site's content as export JSON text. */
  readBack(): Promise<string>;
  /** The login of every staff account the site holds, after the import. */
  staffEmails(): Promise<string[]>;
  /** Every member, with the state the import must have carried: complimentary, tiers, newsletters. */
  memberStates(): Promise<ActualMember[]>;
  /** The site's newsletters: the id Ghost gave each one, and its slug. */
  newsletterRows(): Promise<{ id: string; slug: string }[]>;
  /**
   * Sets each member's newsletters exactly, by the site's ids, in one transaction. An empty list
   * unsubscribes. Ghost's admin API refuses member edits for the migration key (403), so this is
   * written through Ghost's own database connection, as the rest of the runner reads.
   */
  /** The rows a set-up site holds before any write: what a reset must leave in place. */
  rowBaseline(): Promise<Omit<SiteBaseline, 'files'>>;
  setMemberNewsletters(
    assignments: readonly { readonly memberId: string; readonly newsletterIds: readonly string[] }[]
  ): Promise<void>;
}

/** Ghost's admin routes on this site, through the one HTTP client the caller built. */
export interface SiteHttp {
  readonly uploader: Uploader;
  importContent(bytes: Buffer): Promise<void>;
  importMembersCsv(bytes: Buffer): Promise<void>;
}

export interface StartMarker {
  exists(): Promise<boolean>;
  /**
   * Creates the marker exclusively with this record and syncs it. `false` means another run created
   * it first. The marker adds the files the site holds, which only it can list.
   */
  writeExclusive(record: MarkerRecord): Promise<boolean>;
  /** Records that the import passed, with the counts it left, replacing the marker atomically. */
  markPassed(counts: ContentCounts): Promise<void>;
}

export interface SiteImportOptions {
  /**
   * The plaintext bundle tar, already opened by the caller with the tenant's own key: its bytes, or the
   * file it is in. A file is read as a stream, so the bundle's size is not the program's memory.
   */
  readonly bundle: Buffer | { readonly file: string };
  readonly db: SiteDatabase;
  readonly http: SiteHttp;
  readonly marker: StartMarker;
  /** The promotion this import is for, written into the marker so a reset can tell whose it is. */
  readonly identity?: ImportIdentity;
  /** The site's media base, e.g. `https://tenant.example/content`. */
  readonly mediaBase: string;
  /** The demo's host name. */
  readonly demoAddress: string;
  /**
   * The owner's due-diligence reader: a member of the demo. Its row is left out of the members
   * files unless `stays` is true, which is the owner's recorded ruling. It is counted as left out.
   */
  readonly reader: { readonly address: string; readonly stays: boolean };
  /** Every login the new site's staff list must hold, and no other. Compared, never printed. */
  readonly provisionedStaff: readonly string[];
  /**
   * Ghost runs its content and members imports as background jobs: the HTTP answer comes before
   * the rows exist. The counts are read until they match the bundle or this time runs out.
   */
  readonly settle?: { readonly timeoutMs: number; readonly intervalMs: number };
  /**
   * Stop request (SIGTERM, or the caller giving up). Checked before every write: once aborted, the
   * run imports nothing further and refuses at `stopped`. The marker already written stays, so a
   * stopped run is never run again on the same site.
   */
  readonly signal?: AbortSignal;
}

/**
 * The members in the report, named as the contract names them. `in = out + leftOut` must hold or the
 * run fails. `suppressed` members are carried on no newsletter. `leftOut` counts members left out on
 * purpose: no rule leaves one out yet (a paid member is refused by name, not left out), so it is 0.
 */
export interface MemberReport {
  readonly in: number;
  readonly out: number;
  readonly suppressed: number;
  readonly leftOut: number;
}

export interface SiteImportReport {
  readonly counts: ContentCounts;
  readonly members: MemberReport;
  readonly uploads: Record<string, string>;
  /**
   * Files the source did not hold at export: the import went on without them. Counted, with the
   * slugs of the posts that refer to them.
   */
  readonly missingMedia: { readonly count: number; readonly posts: readonly string[] };
}

const COUNT_FIELDS = ['posts', 'pages', 'members'] as const;

function assertCounts(counts: ContentCounts): void {
  for (const field of COUNT_FIELDS) {
    const value: unknown = counts[field];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      throw new SiteImportError('counts', `the bundle's ${field} count is not a whole number`);
    }
  }
}

function stepError(step: SiteImportError['step'], error: unknown): SiteImportError {
  if (error instanceof SiteImportError) return error;
  return new SiteImportError(step, error instanceof Error ? error.name : 'unknown failure');
}

/**
 * Ghost's background imports run in the site's own process: a members import above 500 takes
 * minutes. The default waits up to fifteen minutes before the guard judges what it found.
 */
function membersOf(
  membersCsv: Buffer,
  members: ReturnType<typeof openBundle>['members'],
  slugOf: ReadonlyMap<string, string>
): ImportMembers {
  try {
    return importMembersFrom(membersCsv, members, slugOf);
  } catch (error) {
    throw stepError('import-members', error);
  }
}

/** Lower-case, trimmed logins, so comparisons ignore case and stray spaces. */
function login(value: string): string {
  return value.trim().toLowerCase();
}

/**
 * The members file and the members list with the reader's row removed, and how many rows were
 * removed (0 or 1). The file is re-written from its parsed rows; nothing else in it changes.
 */
export function withoutReader(
  csv: Buffer,
  members: ReturnType<typeof openBundle>['members'],
  address: string
): { csv: Buffer; members: ReturnType<typeof openBundle>['members']; dropped: number } {
  const [header, ...records] = parseCsv(csv.toString('utf8').replace(/^\uFEFF/u, ''));
  const column = header?.map((h) => h.trim().toLowerCase()).indexOf('email') ?? -1;
  if (column === -1) {
    throw new SiteImportError('import-members', 'the members CSV has no email column');
  }
  const kept = records.filter((r) => login(r[column] ?? '') !== login(address));
  const dropped = records.length - kept.length;
  const lines = [header!, ...kept].map((row) =>
    row
      .map((field) => (/[",\r\n]/u.test(field) ? `"${field.split('"').join('""')}"` : field))
      .join(',')
  );
  const listed = members.filter((m) => {
    const email = typeof m.email === 'string' ? login(m.email) : '';
    return email !== login(address);
  });
  return {
    csv: Buffer.from(`${lines.join('\n')}\n`, 'utf8'),
    members: listed,
    dropped,
  };
}

/** The members add up or the run fails: every member in the bundle is in the site, or left out on purpose. */
export function membersAddUp(report: MemberReport): boolean {
  return report.in === report.out + report.leftOut;
}

const DEFAULT_SETTLE = { timeoutMs: 900_000, intervalMs: 2_000 } as const;

/** The slugs of the posts and pages whose content refers to one of the missing files, in content order. */
function postsReferring(contentText: string, rels: readonly string[]): string[] {
  if (rels.length === 0) return [];
  const parsed = JSON.parse(contentText) as { db?: { data?: { posts?: unknown } }[] };
  const posts = Array.isArray(parsed.db?.[0]?.data?.posts)
    ? (parsed.db?.[0]?.data?.posts as Record<string, unknown>[])
    : [];
  const slugs: string[] = [];
  for (const post of posts) {
    const text = JSON.stringify(post);
    if (rels.some((rel) => text.includes(`__GHOST_URL__/content/${rel}`))) {
      const slug = typeof post.slug === 'string' ? post.slug : String(post.id);
      if (!slugs.includes(slug)) slugs.push(slug);
    }
  }
  return slugs;
}

function matches(actual: ContentCounts, expected: ContentCounts): boolean {
  return COUNT_FIELDS.every((field) => actual[field] === expected[field]);
}

/** Reads the counts until they match what the bundle says, or the time runs out; the guard judges the last read. */
async function settledCounts(
  read: () => Promise<ContentCounts>,
  expected: ContentCounts,
  settle: SiteImportOptions['settle']
): Promise<ContentCounts> {
  const { timeoutMs, intervalMs } = settle ?? DEFAULT_SETTLE;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const actual = await read();
    if (matches(actual, expected) || Date.now() >= deadline) return actual;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/**
 * Reads the members until every bundle member is in the site or the time runs out: Ghost's members
 * import is a background job above 500 members, so the members land after the HTTP answer.
 */
async function settledMembers(
  read: () => Promise<ActualMember[]>,
  emails: readonly string[],
  settle: SiteImportOptions['settle']
): Promise<ActualMember[]> {
  const { timeoutMs, intervalMs } = settle ?? DEFAULT_SETTLE;
  const deadline = Date.now() + timeoutMs;
  const wanted = new Set(emails.map((e) => e.toLowerCase()));
  for (;;) {
    const actual = await read();
    const have = new Set(actual.map((m) => m.email.toLowerCase()));
    const all = [...wanted].every((e) => have.has(e));
    if (all || Date.now() >= deadline) return actual;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/** Runs the whole import. Resolves only when the guard's final check passed. */
export async function runSiteImport(options: SiteImportOptions): Promise<SiteImportReport> {
  const stopped = (): void => {
    if (options.signal?.aborted === true) {
      throw new SiteImportError('stopped', 'the run was told to stop before the next write');
    }
  };
  const tar = Buffer.isBuffer(options.bundle)
    ? { files: readTar(options.bundle), media: [] }
    : await readTarFile(options.bundle.file);
  const bundle = openBundle(tar.files, tar.media);
  assertCounts(bundle.counts);
  // Members are translated before anything is written, so a member the import cannot carry refuses
  // the run with no content in the site.
  const slugOf = new Map(bundle.newsletters.map((n) => [n.id, n.slug] as const));
  const reader = options.reader.stays
    ? { csv: bundle.membersCsv, members: bundle.members, dropped: 0 }
    : withoutReader(bundle.membersCsv, bundle.members, options.reader.address);
  const members = membersOf(reader.csv, reader.members, slugOf);
  const contentText = bundle.contentJson.toString('utf8');
  const carriedRels = new Set(
    bundle.mediaFiles.map((file) => file.path.slice(MEDIA_ENTRY_PREFIX.length))
  );
  // A file the source did not hold at export is the one case the import goes on without: it is named
  // and counted. Any other referenced file that is not carried refuses the run at the upload step.
  const danglingRels = new Set(
    bundle.danglingReferences.map((p) => p.slice(MEDIA_ENTRY_PREFIX.length))
  );
  const referenced = referencedMedia(contentText);
  const missingRels = referenced.filter((rel) => danglingRels.has(rel) && !carriedRels.has(rel));
  const missingMedia = {
    count: missingRels.length,
    posts: postsReferring(contentText, missingRels),
  };
  const uploadRels = referenced.filter((rel) => !missingRels.includes(rel));

  const expected: ContentCounts = {
    posts: FRESH_SITE.posts + bundle.counts.posts,
    pages: FRESH_SITE.pages + bundle.counts.pages,
    members: bundle.counts.members - reader.dropped,
  };

  let mediaKeys: string[] = [];
  let uploads = new Map<string, string>();
  let counts: ContentCounts | undefined;
  let importedMembers: ImportMembers | undefined;
  const expectedSlugs = bundle.newsletters.map((n) => n.slug);

  await runSiteImportGuard({
    state: () => options.db.siteState(),
    markerExists: () => options.marker.exists(),
    writeMarker: async () => {
      const rows = await options.db.rowBaseline();
      return options.marker.writeExclusive(
        newMarker(options.identity ?? { promotion: null }, {
          ...rows,
          files: [],
        })
      );
    },
    importAll: async () => {
      // Upload: every referenced carried file, through the site's own upload routes.
      const carried = bundle.mediaFiles.map((file) => ({
        rel: file.path.slice(MEDIA_ENTRY_PREFIX.length),
        size: file.size,
        open: file.open,
      }));
      let upload;
      try {
        upload = await uploadPromotionMedia({
          referenced: uploadRels,
          files: carried,
          recorded: new Map(),
          uploader: options.http.uploader,
          answersAt: () => Promise.resolve(false),
        });
      } catch (error) {
        if (error instanceof ScannerRefusedError) {
          throw new SiteImportError(
            'upload',
            `refused by the scanner: ${error.rel} answered ${String(error.status)}`
          );
        }
        throw stepError('upload', error);
      }
      if (upload.failed.length > 0) {
        throw new SiteImportError(
          'upload',
          `${String(upload.failed.length)} referenced files did not upload`
        );
      }
      uploads = new Map(upload.uploads);
      const prefix = `${options.mediaBase}/`;
      mediaKeys = [...uploads.values()].map((url) => {
        if (!url.startsWith(prefix)) {
          throw new SiteImportError('upload', 'an uploaded address is outside the media base');
        }
        return url.slice(prefix.length);
      });

      // Rewrite: the demo's links, and its own owner, are replaced before anything is written. A
      // missing file's reference is pointed at the address it would have had, so it is not left unresolved.
      let rewritten: string;
      let rewriteUnanswered: string[] = [];
      const rewriteTo = new Map<string, string>(uploads);
      for (const rel of missingRels) rewriteTo.set(rel, `${prefix}${rel}`);
      stopped();
      try {
        const ownerId = await options.db.ownerId();
        const result = rewriteExport(JSON.parse(contentText) as unknown, {
          uploads: rewriteTo,
          demoAddress: options.demoAddress,
          ownerId,
        });
        rewritten = JSON.stringify(result.export);
        rewriteUnanswered = [...result.unanswered];
      } catch (error) {
        throw stepError('rewrite', error);
      }

      if (rewriteUnanswered.length > 0) {
        throw new SiteImportError(
          'rewrite',
          `${String(rewriteUnanswered.length)} content references have no upload`
        );
      }

      stopped();
      try {
        await options.http.importContent(Buffer.from(rewritten, 'utf8'));
      } catch (error) {
        throw stepError('import-content', error);
      }
      // The members import reads no content and writes none, but Ghost runs the content import in
      // the background: members started before it finishes race it for the same site. So the
      // content is read to its end first.
      const contentDone = await settledCounts(
        () => options.db.counts(),
        {
          posts: FRESH_SITE.posts + bundle.counts.posts,
          pages: FRESH_SITE.pages + bundle.counts.pages,
          members: FRESH_SITE.members,
        },
        options.settle
      );
      if (
        contentDone.posts !== FRESH_SITE.posts + bundle.counts.posts ||
        contentDone.pages !== FRESH_SITE.pages + bundle.counts.pages
      ) {
        throw new SiteImportError('import-content', 'the content did not finish importing');
      }
      // The newsletters are created by the content import. Members are given their own choices by id.
      const siteNewsletters = await stepOf('import-content', () => options.db.newsletterRows());
      const idOf = new Map(siteNewsletters.map((n) => [n.slug, n.id] as const));
      const absent = expectedSlugs.filter((slug) => !idOf.has(slug));
      if (absent.length > 0) {
        throw new SiteImportError(
          'import-content',
          `newsletters did not arrive: ${absent.join(', ')}`
        );
      }
      let siteMembers: ActualMember[];
      stopped();
      try {
        await options.http.importMembersCsv(members.csv);
      } catch (error) {
        throw stepError('import-members', error);
      }
      siteMembers = await stepOf('import-members', () =>
        settledMembers(
          () => options.db.memberStates(),
          members.expected.map((m) => m.email),
          options.settle
        )
      );
      const memberIdOf = new Map(siteMembers.map((m) => [m.email.toLowerCase(), m.id] as const));
      const assignments = members.expected.map((want) => {
        const memberId = memberIdOf.get(want.email.toLowerCase());
        if (memberId === undefined) {
          throw new SiteImportError('import-members', 'a member did not arrive');
        }
        return { memberId, newsletterIds: want.newsletters.map((slug) => idOf.get(slug) ?? '') };
      });
      stopped();
      await stepOf('import-members', () => options.db.setMemberNewsletters(assignments));
      importedMembers = members;
    },
    countsAfter: async () => {
      counts = await settledCounts(() => options.db.counts(), expected, options.settle);
      if (!matches(counts, expected) || importedMembers === undefined) return counts;
      // Counts alone cannot show complimentary status, tiers or newsletters: read each member.
      const differences = membersNotCarried(
        importedMembers.expected,
        await options.db.memberStates()
      );
      if (differences.length > 0) {
        throw new SiteImportError(
          'import-members',
          `members not carried exactly: ${differences.join(', ')}`
        );
      }
      return counts;
    },
    expected,
    readBack: () => options.db.readBack(),
    get expectedMediaKeys() {
      return mediaKeys;
    },
    mediaBase: options.mediaBase,
    demoAddress: options.demoAddress,
  });

  if (counts === undefined) throw new SiteImportError('counts', 'the counts were not read');
  const passed: ContentCounts = counts;
  await stepOf('import', () => options.marker.markPassed(passed));
  const memberReport: MemberReport = {
    in: bundle.counts.members,
    out: counts.members,
    suppressed: importedMembers?.suppressed ?? 0,
    leftOut: reader.dropped,
  };
  if (!membersAddUp(memberReport)) {
    throw new SiteImportError('counts', 'the members in, out and left out do not add up');
  }

  // The staff list, after the import, must be exactly the provisioned set. Counts only in the refusal.
  const staff = new Set((await options.db.staffEmails()).map(login));
  const provisioned = new Set(options.provisionedStaff.map(login));
  const same =
    staff.size === provisioned.size && [...provisioned].every((address) => staff.has(address));
  if (!same) {
    throw new SiteImportError(
      'staff',
      `the staff list holds ${String(staff.size)} logins and the provisioned set ${String(provisioned.size)}; they differ`
    );
  }
  return { ...reportFor({ counts, uploads }), members: memberReport, missingMedia };
}

/** Runs one step against the site and names the step if it throws; a refusal passes through. */
async function stepOf<T>(step: SiteImportError['step'], run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw stepError(step, error);
  }
}
