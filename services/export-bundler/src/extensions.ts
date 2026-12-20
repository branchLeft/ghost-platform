import type { ArchiveFile } from './archive.js';
import type { Collection, ExportFile, GhostExportClient } from './ghostExportClient.js';
import type { MediaFilesListing } from './manifest.js';
import type { MediaTreeSource } from './mediaSource.js';
import { MediaTreeRefusedError, MediaTreeTooLargeError, readMediaTree } from './mediaTree.js';
import {
  parseErasureDate,
  countSiteRelativeReferences,
  planMedia,
  scanMediaReferences,
  type MediaProbe,
} from './mediaManifest.js';

/**
 * The three gaps the first bundler only named: media, members and their
 * subscriptions, and comments with their moderation state. Each is fetched
 * and then checked against an authoritative count, so an extension is
 * `complete` only when what the archive carries is what the source says
 * exists. A fetch that fails or falls short is reported as `failed` or
 * `partial`, and the manifest says so; it never claims completeness over a
 * short archive.
 */

export type ExtensionName = 'media' | 'media_files' | 'members_and_subscriptions' | 'comments';
export type ExtensionStatus = 'complete' | 'partial' | 'failed';

export interface ExtensionReport {
  readonly name: ExtensionName;
  readonly status: ExtensionStatus;
  /** What the source says exists; `null` when the source could not be asked. */
  readonly expected: number | null;
  /** What the archive actually carries. */
  readonly present: number;
  /** Why it is not complete; empty when it is. */
  readonly notes: readonly string[];
  /** Facts about what was included, which say nothing about completeness. */
  readonly info: readonly string[];
}

export interface ExtensionOutcome {
  readonly report: ExtensionReport;
  readonly files: readonly ArchiveFile[];
  /** Set by `media_files` only: the list that goes in the manifest. */
  readonly mediaFiles?: MediaFilesListing;
}

/** Where a demo slot's served media tree is read from. */
export interface MediaTreeConfig {
  /** Reads the slot's `images`, `media` and `files` from a throwaway read-only container. */
  readonly source: MediaTreeSource;
  /** The destination tier's upload ceiling; a larger file is listed, not carried. */
  readonly uploadCeilingBytes: number;
}

export interface MediaConfig {
  /** The base URL the tenant's own rendered environment serves media from; `null` when it has none. */
  readonly baseUrl: string | null;
  /** The day after which the public addresses stop working: the tenant's erasure date, YYYY-MM-DD. */
  readonly erasureDate: string;
}

export interface ExtensionDeps {
  readonly client: GhostExportClient;
  readonly mediaProbe: MediaProbe;
  readonly baseUrl: string;
  readonly tenantId: string;
  readonly media: MediaConfig;
  /** Set for a demo slot, whose media is local files rather than object-storage addresses. */
  readonly mediaTree?: MediaTreeConfig;
  readonly nowSeconds: number;
  readonly contentJson: string;
  /**
   * A promotion carries a demo's comments as a count only: their text and their authors are not
   * imported, so they are not copied. The ordinary tenant export keeps them.
   */
  readonly commentsAsCount?: boolean;
}

export const MEMBERS_ENTRY = 'members.json';
export const MEMBERS_CSV_ENTRY = 'members.csv';
export const COMMENTS_ENTRY = 'comments.json';
export const MEDIA_ADDRESSES_ENTRY = 'media_addresses.json';

/** Ghost's admin comment list returns these two; it leaves `deleted` out, which the manifest names. */
export const COMMENT_STATUSES: readonly string[] = ['published', 'hidden'];

type Row = Record<string, unknown>;

/**
 * The manifest sits beside the archive in the clear, so a failure is named
 * by its kind and route only, never by a message that could echo Ghost's
 * response body, which can hold a member's data.
 */
function describe(err: unknown): string {
  if (!(err instanceof Error)) return 'unknown failure';
  const { route, status } = err as { route?: unknown; status?: unknown };
  return typeof route === 'string' && typeof status === 'number'
    ? `${err.name} on ${route.split('?')[0]} (${status})`
    : err.name;
}

function failure(name: ExtensionName, err: unknown): ExtensionOutcome {
  return {
    report: {
      name,
      status: 'failed',
      expected: null,
      present: 0,
      notes: [describe(err)],
      info: [],
    },
    files: [],
  };
}

function json(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

/** Counts distinct, non-empty ids; every other row is one the archive cannot vouch for. */
function distinctIds(items: readonly Row[]): { distinct: number; unidentified: number } {
  const seen = new Set<string>();
  let unidentified = 0;
  for (const row of items) {
    const id = row.id;
    if (typeof id !== 'string' || id.length === 0 || seen.has(id)) unidentified += 1;
    else seen.add(id);
  }
  return { distinct: seen.size, unidentified };
}

function statusFor(notes: readonly string[]): ExtensionStatus {
  return notes.length === 0 ? 'complete' : 'partial';
}

export async function collectMembers(deps: ExtensionDeps): Promise<ExtensionOutcome> {
  let members: Collection;
  let csv: ExportFile;
  try {
    members = await deps.client.fetchMembers(deps.baseUrl);
    csv = await deps.client.fetchMembersCsv(deps.baseUrl);
  } catch (err) {
    return failure('members_and_subscriptions', err);
  }
  const notes: string[] = [];
  const { distinct, unidentified } = distinctIds(members.items);
  if (members.items.length !== members.total) {
    notes.push(`read ${members.items.length} members, Ghost counts ${members.total}`);
  }
  if (unidentified > 0) notes.push(`${unidentified} member rows have a missing or repeated id`);
  const withoutSubscriptions = members.items.filter((m) => !Array.isArray(m.subscriptions)).length;
  if (withoutSubscriptions > 0) {
    notes.push(`${withoutSubscriptions} member rows carry no subscription list`);
  }
  const subscriptions = members.items.reduce(
    (n, m) => n + (Array.isArray(m.subscriptions) ? m.subscriptions.length : 0),
    0
  );
  return {
    report: {
      name: 'members_and_subscriptions',
      status: statusFor(notes),
      expected: members.total,
      present: distinct,
      notes,
      info: [`${subscriptions} subscription records included`],
    },
    files: [
      { name: MEMBERS_ENTRY, data: json({ members: members.items }) },
      { name: MEMBERS_CSV_ENTRY, data: csv.body },
    ],
  };
}

function reportCountOf(comment: Row): number {
  const count = comment.count;
  if (typeof count === 'object' && count !== null) {
    const reports = (count as Row).reports;
    if (typeof reports === 'number' && reports > 0) return reports;
  }
  return 0;
}

export async function collectComments(deps: ExtensionDeps): Promise<ExtensionOutcome> {
  let comments: Collection;
  try {
    comments = await deps.client.fetchComments(deps.baseUrl);
  } catch (err) {
    return failure('comments', err);
  }
  if (deps.commentsAsCount === true) {
    // Count only: the bundle says how many comments the demo held, and no text, status or author.
    const complete = comments.items.length === comments.total;
    return {
      report: {
        name: 'comments',
        status: complete ? 'complete' : 'partial',
        expected: comments.total,
        present: comments.items.length,
        notes: complete
          ? []
          : [`read ${comments.items.length} comments, Ghost counts ${comments.total}`],
        info: ['carried as a count only: comment text and authors are not in this bundle'],
      },
      files: [{ name: COMMENTS_ENTRY, data: json({ comments: [], count: comments.total }) }],
    };
  }
  const notes: string[] = [];
  const { distinct, unidentified } = distinctIds(comments.items);
  if (comments.items.length !== comments.total) {
    notes.push(`read ${comments.items.length} comments, Ghost counts ${comments.total}`);
  }
  if (unidentified > 0) notes.push(`${unidentified} comment rows have a missing or repeated id`);

  const exported: Row[] = [];
  let unreadable = 0;
  let reportsMissing = 0;
  for (const comment of comments.items) {
    const status = comment.status;
    const stateKnown = typeof status === 'string' && COMMENT_STATUSES.includes(status);
    if (!stateKnown) unreadable += 1;
    const expectedReports = reportCountOf(comment);
    let reports: readonly Row[] = [];
    let reportsRead = true;
    if (expectedReports > 0 && typeof comment.id === 'string') {
      try {
        const read = await deps.client.fetchCommentReports(deps.baseUrl, comment.id);
        reports = read.items;
        reportsRead = read.items.length === read.total && read.total === expectedReports;
      } catch {
        reportsRead = false;
      }
      if (!reportsRead) reportsMissing += 1;
    }
    exported.push({
      ...comment,
      moderation: {
        status: stateKnown ? status : null,
        reportCount: expectedReports,
        reports,
        reportsComplete: reportsRead,
      },
    });
  }
  if (unreadable > 0) notes.push(`${unreadable} comments have no readable moderation status`);
  if (reportsMissing > 0)
    notes.push(`${reportsMissing} comments have reports that could not be read in full`);

  const byStatus = COMMENT_STATUSES.map(
    (s) => `${exported.filter((c) => (c.moderation as Row).status === s).length} ${s}`
  ).join(', ');
  return {
    report: {
      name: 'comments',
      status: statusFor(notes),
      expected: comments.total,
      present: distinct,
      notes,
      info: [`moderation states: ${byStatus}`],
    },
    files: [{ name: COMMENTS_ENTRY, data: json({ comments: exported }) }],
  };
}

export async function collectMedia(deps: ExtensionDeps): Promise<ExtensionOutcome> {
  if (deps.media.baseUrl === null) {
    return {
      report: {
        name: 'media',
        status: 'failed',
        expected: null,
        present: 0,
        notes: ["the tenant's rendered environment names no object-storage media address"],
        info: [],
      },
      files: [],
    };
  }
  try {
    const erasureDate = parseErasureDate(deps.media.erasureDate, deps.nowSeconds);
    const scan = scanMediaReferences(deps.contentJson, deps.media.baseUrl);
    const plan = await planMedia(scan, deps.media.baseUrl, deps.mediaProbe);
    const omittedSiteRelative = countSiteRelativeReferences(deps.contentJson);
    // An outside-prefix refusal is another tenant's or an external object: a fact, not a gap.
    // An in-prefix refusal is the tenant's own file, which the archive does not carry.
    const outsidePrefix = plan.refused.filter((r) => r.reason === 'outside-tenant-prefix').length;
    const unsafeKey = plan.refused.length - outsidePrefix;
    const notes: string[] = [];
    if (plan.missing.length > 0) {
      notes.push(`${plan.missing.length} referenced objects are not in storage`);
    }
    if (plan.unverified.length > 0) {
      notes.push(`${plan.unverified.length} referenced objects could not be checked`);
    }
    if (unsafeKey > 0) {
      notes.push(
        `${unsafeKey} tenant media references have unsafe object keys and were not listed`
      );
    }
    if (omittedSiteRelative > 0) {
      notes.push(
        `${omittedSiteRelative} site-relative media references were omitted, with no object key to list`
      );
    }
    return {
      report: {
        name: 'media',
        status: statusFor(notes),
        expected: scan.keys.length,
        present: plan.addresses.length,
        notes,
        info: [
          `${outsidePrefix} references under another prefix were refused and not listed`,
          `public addresses only, no media bytes: they stop working after ${erasureDate}`,
        ],
      },
      files: [
        {
          name: MEDIA_ADDRESSES_ENTRY,
          data: json({
            tenantId: deps.tenantId,
            erasureDate,
            addresses: plan.addresses,
            missing: plan.missing,
            unverified: plan.unverified,
            refused: plan.refused,
          }),
        },
      ],
    };
  } catch (err) {
    return failure('media', err);
  }
}

/**
 * The originals of a demo slot's served media tree. A link, a device or any
 * other non-file in the tree is not a failure to report but a refusal, and it
 * ends the export: the error is thrown, never turned into a report.
 */
export async function collectMediaFiles(deps: ExtensionDeps): Promise<ExtensionOutcome> {
  const tree = deps.mediaTree;
  if (tree === undefined) throw new Error('collectMediaFiles needs a media tree');
  let result;
  try {
    result = await readMediaTree({ ...tree, contentJson: deps.contentJson });
  } catch (err) {
    if (err instanceof MediaTreeRefusedError || err instanceof MediaTreeTooLargeError) throw err;
    return failure('media_files', err);
  }
  const { listing } = result;
  const oversized = listing.files.filter((f) => f.status === 'oversized');
  const notSent = listing.files.filter((f) => f.status === 'not-sent');
  const notes: string[] = [];
  if (listing.unrepresentable.length > 0) {
    notes.push(
      `${listing.unrepresentable.length} files have names the bundle cannot carry and were listed, not carried`
    );
  }
  return {
    report: {
      name: 'media_files',
      status: statusFor(notes),
      expected: listing.treeFileCount,
      present: listing.files.length + listing.unreferenced.length,
      notes,
      info: [
        `${result.files.length} referenced files carried`,
        `${listing.unreferenced.length} files no content references counted, left out`,
        `${notSent.length} files under media listed, not sent`,
        `${oversized.length} files over the upload ceiling listed, not carried`,
        `${listing.danglingReferences.length} references to files the tree does not hold`,
      ],
    },
    files: result.files,
    mediaFiles: listing,
  };
}

/** Runs them all; one failing never stops the others. A media tree refusal still ends the export. */
export async function collectExtensions(deps: ExtensionDeps): Promise<readonly ExtensionOutcome[]> {
  const outcomes = [
    await collectMedia(deps),
    await collectMembers(deps),
    await collectComments(deps),
  ];
  return deps.mediaTree === undefined ? outcomes : [...outcomes, await collectMediaFiles(deps)];
}
