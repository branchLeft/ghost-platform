import type { ContentCounts } from './bundleReader.js';
import { demoOriginForms, demoOriginPattern } from './demoOrigin.js';
import { scanMediaReferences } from './mediaManifest.js';

/**
 * The guard around a promotion's first write to the new site. Pure: every read and write goes
 * through an injected function, so nothing here knows about a database, a container or a key.
 *
 * Order is the rule: the site is read and refused unless it is a set-up site that nothing has
 * been imported into; the start marker is checked; the marker is created exclusively; and only
 * then does the first write happen. After the import the counts and the media are read back and
 * must agree with what the bundle says it carried.
 *
 * The marker is cleared only by the site reset. It may be cleared only after the
 * site's database has been read back as fresh. The guard does not rely on the marker alone: a
 * site holding posts beyond a fresh one is refused whether or not the marker exists.
 */

export type GuardStep =
  | 'state'
  | 'marker-check'
  | 'marker-write'
  | 'upload'
  | 'rewrite'
  | 'import-content'
  | 'import-members'
  | 'import'
  | 'counts'
  | 'readback'
  | 'staff'
  | 'addresses'
  | 'fresh-site'
  | 'stopped';

/** What the site holds before any write. */
export interface SiteState {
  readonly members: number;
  readonly posts: number;
  readonly pages: number;
  /** False only when the owner has never signed in. Anything else is refused. */
  readonly ownerSignedIn: boolean;
}

/**
 * What a set-up site holds before any import, observed from Ghost 6.79.0's seed fixtures and
 * the owner step: the seeded "coming-soon" post is deleted, and the "about" page is kept.
 */
export const FRESH_SITE = { posts: 0, pages: 1, members: 0 } as const;

export interface SiteImportDeps {
  readonly state: () => Promise<SiteState>;
  readonly markerExists: () => Promise<boolean>;
  /**
   * Creates the marker exclusively and syncs it to disk. Resolves `true` only when this call
   * created it; `false` means another run got there first.
   */
  readonly writeMarker: () => Promise<boolean>;
  /** Content, then members, through the site's own Ghost. The first write. */
  readonly importAll: () => Promise<void>;
  /** Counts read back through the site's database after the import. */
  readonly countsAfter: () => Promise<ContentCounts>;
  /** What the bundle says the import should hold. */
  readonly expected: ContentCounts;
  /** The site's content, read back as the export JSON text. */
  readonly readBack: () => Promise<string>;
  /** The object keys the rewritten export says were uploaded to this tenant's folder. */
  readonly expectedMediaKeys: readonly string[];
  /** The tenant's media base, origin and prefix, e.g. `https://media.example/tenant-prefix`. */
  readonly mediaBase: string;
  /** The demo's host name, e.g. `demo.example`. Any scheme, letter case or port. */
  readonly demoAddress: string;
}

export class SiteImportError extends Error {
  constructor(
    readonly step: GuardStep,
    readonly reason: string
  ) {
    super(`site import refused at ${step}: ${reason}`);
    this.name = 'SiteImportError';
  }
}

const COUNT_FIELDS = ['posts', 'pages', 'members'] as const;

/** Every count must equal what the bundle says the import holds. A missing or unknown count is a mismatch. */
export function countMismatches(expected: ContentCounts, actual: ContentCounts): string[] {
  return COUNT_FIELDS.flatMap((field) =>
    actual[field] === expected[field]
      ? []
      : [`${field}: expected ${expected[field]}, found ${String(actual[field])}`]
  );
}

/**
 * Judges the site's read-back content. Links to other origins are ordinary outside links and are
 * not judged. Three things are refused: a link to the demo host in any scheme or letter case; a
 * reference left unresolved; and a media reference outside this tenant's folder. The expected
 * media keys must all be present. Returns one reason per problem, never an address or a key.
 */
export function addressProblems(
  readBack: string,
  expectedMediaKeys: readonly string[],
  mediaBase: string,
  demoAddress: string
): string[] {
  const problems: string[] = [];
  // Ghost keeps its own uploads in the placeholder form after an import. An upload this bundle made
  // is therefore read as the address it is, before the checks below; anything else is judged as written.
  let normalised = readBack;
  for (const key of expectedMediaKeys) {
    normalised = normalised.split(`__GHOST_URL__/content/${key}`).join(`${mediaBase}/${key}`);
  }
  let origins: string[];
  try {
    origins = demoOriginForms(demoAddress);
  } catch {
    throw new SiteImportError('addresses', 'the demo address is not usable');
  }
  if (demoOriginPattern(origins).test(normalised)) problems.push('a link still names the demo');

  const unresolved = /__GHOST_URL__\/content\/|(?:^|["'\s(=,])\\?\/content\\?\//;
  if (unresolved.test(normalised)) problems.push('a media reference was not rewritten');

  let scan;
  try {
    scan = scanMediaReferences(normalised, mediaBase);
  } catch {
    throw new SiteImportError('addresses', 'the tenant media base is not usable');
  }
  if (scan.refused.length > 0) {
    problems.push("a media reference is outside this tenant's folder");
  }

  const found = new Set(scan.keys);
  const missing = expectedMediaKeys.filter((key) => !found.has(key));
  if (missing.length > 0) {
    problems.push(
      `${missing.length} of ${expectedMediaKeys.length} expected media are not in the read-back`
    );
  }
  return [...new Set(problems)];
}

/**
 * The report may carry only counts and the upload map. Any other field passed in, such as a
 * key or a token, is dropped here so it cannot be printed by mistake.
 */
export function reportFor(input: { counts: ContentCounts; uploads: ReadonlyMap<string, string> }): {
  counts: ContentCounts;
  uploads: Record<string, string>;
} {
  return {
    counts: { posts: input.counts.posts, pages: input.counts.pages, members: input.counts.members },
    uploads: Object.fromEntries(input.uploads),
  };
}

/**
 * Runs one injected step and names it if it throws. The cause's class only, never its message. A
 * SiteImportError from inside a step already names its own step, and passes through unchanged.
 */
async function at<T>(step: GuardStep, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof SiteImportError) throw error;
    throw new SiteImportError(step, error instanceof Error ? error.name : 'unknown failure');
  }
}

function freshProblems(state: SiteState): string[] {
  const problems: string[] = [];
  if (state.members !== 0) problems.push(`the site already holds ${state.members} members`);
  if (state.ownerSignedIn !== false) problems.push('the owner has signed in, or that is not known');
  if (state.posts !== FRESH_SITE.posts) {
    problems.push(
      `the site holds ${String(state.posts)} posts, a set-up site holds ${FRESH_SITE.posts}`
    );
  }
  if (state.pages !== FRESH_SITE.pages) {
    problems.push(
      `the site holds ${String(state.pages)} pages, a set-up site holds ${FRESH_SITE.pages}`
    );
  }
  return problems;
}

/** Runs the guard around the first write. Resolves only when every check passed. */
export async function runSiteImportGuard(deps: SiteImportDeps): Promise<void> {
  const state = await at('state', deps.state);
  const stateProblems = freshProblems(state);
  if (stateProblems.length > 0) {
    throw new SiteImportError('fresh-site', stateProblems.join('; '));
  }

  if ((await at('marker-check', deps.markerExists)) !== false) {
    throw new SiteImportError(
      'marker-check',
      'an import was already started on this site, or that is not known'
    );
  }

  // The marker is created before the first write and never after.
  const created = await at('marker-write', deps.writeMarker);
  if (created !== true) {
    throw new SiteImportError(
      'marker-write',
      'the marker was not created by this run: another run started first'
    );
  }

  await at('import', deps.importAll);

  const counts = await at('counts', deps.countsAfter);
  const mismatches = countMismatches(deps.expected, counts);
  if (mismatches.length > 0) throw new SiteImportError('counts', mismatches.join('; '));

  const readBack = await at('readback', deps.readBack);
  if (typeof readBack !== 'string') {
    throw new SiteImportError('readback', 'the read-back was not text');
  }
  if (readBack.trim() === '{}') {
    throw new SiteImportError('readback', 'the read-back is an empty object');
  }
  const expectedContent = deps.expected.posts + deps.expected.pages + deps.expected.members;
  if (readBack.trim() === '' && (expectedContent > 0 || deps.expectedMediaKeys.length > 0)) {
    throw new SiteImportError(
      'readback',
      'the read-back is empty where the bundle expects content'
    );
  }
  const problems = addressProblems(
    readBack,
    deps.expectedMediaKeys,
    deps.mediaBase,
    deps.demoAddress
  );
  if (problems.length > 0) throw new SiteImportError('addresses', problems.join('; '));
}
