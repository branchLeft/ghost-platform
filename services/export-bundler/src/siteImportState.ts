/**
 * What the host compares with the import's record, read-only: the counts of posts, pages and members,
 * and the newest change time of posts, pages, members and settings. Fixed words and numbers, no
 * content. A setting Ghost writes by itself, with nobody touching the site, is left out by name here.
 */
import type { ContentCounts } from './bundleReader.js';

/** Settings Ghost changes on its own at start; none has been found (see the image test). */
export const SETTINGS_GHOST_WRITES_ITSELF: readonly string[] = [];

export interface SiteStateReport {
  readonly counts: ContentCounts;
  /** The newest change time, with its offset, or null when nothing carries one. */
  readonly newest: string | null;
}

/** The newest of the given times, as ISO text with a numeric offset (the host reads it with `fromisoformat`). */
export function newestOf(times: readonly (Date | string | null | undefined)[]): string | null {
  let newest: number | undefined;
  for (const time of times) {
    if (time === null || time === undefined) continue;
    const at = time instanceof Date ? time.getTime() : Date.parse(`${time.replace(' ', 'T')}Z`);
    if (Number.isNaN(at)) continue;
    if (newest === undefined || at > newest) newest = at;
  }
  return newest === undefined ? null : new Date(newest).toISOString().replace('Z', '+00:00');
}

export function stateLine(
  counts: ContentCounts,
  times: readonly (Date | string | null | undefined)[]
): string {
  const report: SiteStateReport = {
    counts: { posts: counts.posts, pages: counts.pages, members: counts.members },
    newest: newestOf(times),
  };
  return `${JSON.stringify(report)}\n`;
}
