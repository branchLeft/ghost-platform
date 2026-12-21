/**
 * The record the import leaves on the site, in the start marker file. The marker is created before the
 * first write and says what the import is for and what the site held before it; the reset reads it to
 * know whose import it is emptying and what is not the import's. Everything here is ids and counts:
 * no address, key or member detail.
 */
import type { ContentCounts } from './bundleReader.js';

/** What a set-up site held before the import: the rows and files the import did not write. */
export interface SiteBaseline {
  readonly posts: readonly string[];
  readonly tags: readonly string[];
  readonly newsletters: readonly string[];
  readonly labels: readonly string[];
  /** Files under the site's media folders, relative to its content folder. */
  readonly files: readonly string[];
}

/** The promotion the import runs for, as the host named it. Null when none was named. */
export interface ImportIdentity {
  readonly promotion: string | null;
}

export interface MarkerRecord extends ImportIdentity {
  readonly version: 1;
  readonly baseline: SiteBaseline;
  /** The counts the passed import left; null until the import has passed. */
  readonly passed: ContentCounts | null;
  /** Set when a reset has begun, so a second run finishes it whatever the kill left behind. */
  readonly resetting: { readonly promotion: string } | null;
}

const EMPTY_BASELINE: SiteBaseline = {
  posts: [],
  tags: [],
  newsletters: [],
  labels: [],
  files: [],
};

export function newMarker(identity: ImportIdentity, baseline: SiteBaseline): MarkerRecord {
  return { version: 1, ...identity, baseline, passed: null, resetting: null };
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

function textOrNull(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** The record a marker file holds, or `undefined` for a file that holds none (an empty or foreign marker). */
export function parseMarker(text: string): MarkerRecord | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const row = parsed as Record<string, unknown>;
  if (row.version !== 1) return undefined;
  const base = (row.baseline ?? EMPTY_BASELINE) as Record<string, unknown>;
  const passed = row.passed as Record<string, unknown> | null | undefined;
  const resetting = row.resetting as Record<string, unknown> | null | undefined;
  return {
    version: 1,
    promotion: textOrNull(row.promotion),
    baseline: {
      posts: strings(base.posts),
      tags: strings(base.tags),
      newsletters: strings(base.newsletters),
      labels: strings(base.labels),
      files: strings(base.files),
    },
    passed:
      passed !== null &&
      passed !== undefined &&
      typeof passed.posts === 'number' &&
      typeof passed.pages === 'number' &&
      typeof passed.members === 'number'
        ? { posts: passed.posts, pages: passed.pages, members: passed.members }
        : null,
    resetting:
      resetting !== null && resetting !== undefined && typeof resetting.promotion === 'string'
        ? { promotion: resetting.promotion }
        : null,
  };
}
