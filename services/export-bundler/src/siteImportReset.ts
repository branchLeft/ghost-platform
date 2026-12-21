/**
 * The importer's half of `import-reset`: empty an earlier import of a site so a new attempt can run.
 * The host decides from its own records (the approval, the time, whether the site was published) and
 * only then calls `--reset --promotion <id>`; this program checks what it can see for itself, and
 * otherwise changes nothing and refuses by name:
 *
 *   - the earlier import passed (`no-earlier-import`) and ran for the same request (`other-request`);
 *   - nothing has used the site since: its owner has not signed in and it holds what the import left
 *     (`site-published`).
 *
 * The marker is cleared last, and only after the site reads back as fresh. A reset begun is written
 * into the marker first, so a kill in the middle and a second call end in the same clean site.
 */
import type { ContentCounts } from './bundleReader.js';
import { FRESH_SITE, type SiteState } from './siteImportGuard.js';
import type { MarkerRecord, SiteBaseline } from './siteImportMarker.js';

export type ResetRefusal = 'site-published' | 'other-request' | 'no-earlier-import';

export class ResetRefusedError extends Error {
  readonly reason: ResetRefusal;
  constructor(reason: ResetRefusal) {
    super(reason);
    this.name = 'ResetRefusedError';
    this.reason = reason;
  }
}

export interface ResetPorts {
  readMarker(): Promise<MarkerRecord | undefined>;
  /** Replaces the marker with this record, atomically and synced. */
  writeMarker(record: MarkerRecord): Promise<void>;
  removeMarker(): Promise<void>;
  siteState(): Promise<SiteState>;
  counts(): Promise<ContentCounts>;
  /** Deletes every member, and every post, tag, newsletter and label the baseline does not name. */
  removeRows(baseline: SiteBaseline): Promise<void>;
  /** Deletes every media file the baseline does not name. */
  removeFiles(baseline: SiteBaseline): Promise<void>;
}

function sameCounts(a: ContentCounts, b: ContentCounts): boolean {
  return a.posts === b.posts && a.pages === b.pages && a.members === b.members;
}

/** Empties the earlier import of the site. Resolves when the site waits for an import again. */
export async function resetImport(promotion: string, ports: ResetPorts): Promise<void> {
  const marker = await ports.readMarker();
  if (marker === undefined) throw new ResetRefusedError('no-earlier-import');
  // Whoever is resuming, the owner must still not have signed in: a reset begun before the owner
  // signed in must not delete what the owner has since made.
  const before = await ports.siteState();
  if (marker.resetting !== null) {
    // A reset already begun is finished, for the request that began it only.
    if (marker.resetting.promotion !== promotion) throw new ResetRefusedError('other-request');
    if (before.ownerSignedIn !== false) throw new ResetRefusedError('site-published');
  } else {
    if (marker.passed === null) throw new ResetRefusedError('no-earlier-import');
    if (marker.promotion !== null && marker.promotion !== promotion) {
      throw new ResetRefusedError('other-request');
    }
    const counts = await ports.counts();
    if (before.ownerSignedIn !== false || !sameCounts(counts, marker.passed)) {
      throw new ResetRefusedError('site-published');
    }
    await ports.writeMarker({ ...marker, resetting: { promotion } });
  }

  await ports.removeRows(marker.baseline);
  await ports.removeFiles(marker.baseline);

  const after = await ports.counts();
  const state = await ports.siteState();
  if (
    after.posts !== FRESH_SITE.posts ||
    after.pages !== FRESH_SITE.pages ||
    after.members !== FRESH_SITE.members ||
    state.ownerSignedIn !== false
  ) {
    throw new Error('the site did not read back as fresh');
  }
  await ports.removeMarker();
}
