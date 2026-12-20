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
import { openBundle, parseCsv, readTar, type ContentCounts } from './bundleReader.js';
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
  /** Every member, with the state the import must have carried: complimentary, tiers, subscription. */
  memberStates(): Promise<ActualMember[]>;
  /** The login of every staff account the site holds, after the import. */
  staffEmails(): Promise<string[]>;
}

/** Ghost's admin routes on this site, through the one HTTP client the caller built. */
export interface SiteHttp {
  readonly uploader: Uploader;
  importContent(bytes: Buffer): Promise<void>;
  importMembersCsv(bytes: Buffer): Promise<void>;
}

export interface StartMarker {
  exists(): Promise<boolean>;
  /** Creates the marker exclusively and syncs it. `false` means another run created it first. */
  writeExclusive(): Promise<boolean>;
}

export interface SiteImportOptions {
  /** The plaintext bundle tar, already opened by the caller with the tenant's own key. */
  readonly bundle: Buffer;
  readonly db: SiteDatabase;
  readonly http: SiteHttp;
  readonly marker: StartMarker;
  /** The site's media base, e.g. `https://tenant.example/content`. */
  readonly mediaBase: string;
  /** The demo's host name. */
  readonly demoAddress: string;
  /**
   * The owner's due-diligence reader: a member of the demo. Its row is left out of the members
   * file unless `stays` is true, which is the owner's recorded ruling. Counts say what was left out.
   */
  readonly reader: { readonly address: string; readonly stays: boolean };
  /** Every login the new site's staff list must hold, and no other. Compared, never printed. */
  readonly provisionedStaff: readonly string[];
  /**
   * Ghost runs its content and members imports as background jobs: the HTTP answer comes before
   * the rows exist. The counts are read until they match the bundle or this time runs out.
   */
  readonly settle?: { readonly timeoutMs: number; readonly intervalMs: number };
}

export interface SiteImportReport {
  readonly counts: ContentCounts;
  readonly uploads: Record<string, string>;
  /** Members imported unsubscribed (suppressed or unsubscribed in the source), so not mailable. */
  readonly unmailable: number;
  /** People the run left out on purpose, counted so they are not read as lost. */
  readonly leftOut: { readonly members: number };
}

/** Lower-case, trimmed logins, so comparisons ignore case and stray spaces. */
function login(value: string): string {
  return value.trim().toLowerCase();
}

/**
 * The members file with the reader's row removed, and how many rows were removed (0 or 1). The
 * file is re-written from its parsed rows; nothing else in it changes.
 */
export function withoutReader(csv: Buffer, address: string): { csv: Buffer; dropped: number } {
  const [header, ...records] = parseCsv(csv.toString('utf8').replace(/^\uFEFF/u, ''));
  const column = header?.map((h) => h.trim().toLowerCase()).indexOf('email') ?? -1;
  if (column === -1) {
    throw new SiteImportError('import-members', 'the members file has no email column');
  }
  const kept = records.filter((r) => login(r[column] ?? '') !== login(address));
  const dropped = records.length - kept.length;
  const lines = [header!, ...kept].map((row) =>
    row
      .map((field) => (/[",\r\n]/u.test(field) ? `"${field.split('"').join('""')}"` : field))
      .join(',')
  );
  return { csv: Buffer.from(`${lines.join('\n')}\n`, 'utf8'), dropped };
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
function membersOf(membersCsv: Buffer): ImportMembers {
  try {
    return importMembersFrom(membersCsv);
  } catch (error) {
    throw stepError('import-members', error);
  }
}

const DEFAULT_SETTLE = { timeoutMs: 900_000, intervalMs: 2_000 } as const;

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

/** Runs the whole import. Resolves only when the guard's final check passed. */
export async function runSiteImport(options: SiteImportOptions): Promise<SiteImportReport> {
  const bundle = openBundle(readTar(options.bundle));
  assertCounts(bundle.counts);
  // Members are translated before anything is written, so a member the import cannot carry refuses
  // the run with no content in the site.
  const reader = options.reader.stays
    ? { csv: bundle.membersCsv, dropped: 0 }
    : withoutReader(bundle.membersCsv, options.reader.address);
  const members = membersOf(reader.csv);

  const expected: ContentCounts = {
    posts: FRESH_SITE.posts + bundle.counts.posts,
    pages: FRESH_SITE.pages + bundle.counts.pages,
    members: bundle.counts.members - reader.dropped,
  };

  let mediaKeys: string[] = [];
  let uploads = new Map<string, string>();
  let counts: ContentCounts | undefined;
  let importedMembers: ImportMembers | undefined;

  await runSiteImportGuard({
    state: () => options.db.siteState(),
    markerExists: () => options.marker.exists(),
    writeMarker: () => options.marker.writeExclusive(),
    importAll: async () => {
      // Upload: every referenced carried file, through the site's own upload routes.
      const contentText = bundle.contentJson.toString('utf8');
      const carried = bundle.mediaFiles.map((file) => ({
        rel: file.path.slice(MEDIA_ENTRY_PREFIX.length),
        data: file.data,
      }));
      let upload;
      try {
        upload = await uploadPromotionMedia({
          referenced: referencedMedia(contentText),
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

      // Rewrite: the demo's links, and its own owner, are replaced before anything is written.
      let rewritten: string;
      let rewriteUnanswered: string[] = [];
      try {
        const ownerId = await options.db.ownerId();
        const result = rewriteExport(JSON.parse(contentText) as unknown, {
          uploads,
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
      try {
        await options.http.importMembersCsv(members.csv);
      } catch (error) {
        throw stepError('import-members', error);
      }
      importedMembers = members;
    },
    countsAfter: async () => {
      counts = await settledCounts(() => options.db.counts(), expected, options.settle);
      if (!matches(counts, expected) || importedMembers === undefined) return counts;
      // Counts alone cannot show complimentary status, tiers or subscriptions: read each member.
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
  return {
    ...reportFor({ counts, uploads }),
    unmailable: importedMembers?.unmailable ?? 0,
    leftOut: { members: reader.dropped },
  };
}
