import type { ContentCounts } from './bundleReader.js';

/**
 * The guard around a promotion's first write to the new site (branchLeft/workspace#5355,
 * slice 1). Pure: every read and write goes through an injected function, so nothing here
 * knows about a database, a container or a key.
 *
 * Order is the rule: the site is read, refused unless it is fresh, the start marker is
 * checked, then the marker is written, and only then does the first write happen. A run that
 * dies after the marker is never started again by this code; clearing it is #3898's reset.
 * The counts and the media addresses are read back after the import and must agree.
 */

export type GuardStep = 'fresh-site' | 'marker' | 'import' | 'counts' | 'addresses';

/** What the site holds before any write. */
export interface SiteState {
  readonly members: number;
  /** True once the owner has signed in to this site: a fresh site has never been used. */
  readonly ownerSignedIn: boolean;
}

export interface SiteImportDeps {
  readonly state: () => Promise<SiteState>;
  readonly markerExists: () => Promise<boolean>;
  /** Written before `importAll` is called; a second run finds it and refuses. */
  readonly writeMarker: () => Promise<void>;
  /** Content, then members, through the site's own Ghost. The first write. */
  readonly importAll: () => Promise<void>;
  /** Counts read back through the site's database after the import. */
  readonly countsAfter: () => Promise<ContentCounts>;
  readonly expected: ContentCounts;
  /** Every media address and link the site now holds, read back from the database. */
  readonly addressesAfter: () => Promise<readonly string[]>;
  /** The origin the new site's media must be served from, e.g. `https://media.example`. */
  readonly ownMediaOrigin: string;
  /** The demo's own origin, which no link may still name after the import. */
  readonly demoOrigin: string;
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

/** Every count must equal what the bundle carried plus what the site held before (zero). */
export function countMismatches(expected: ContentCounts, actual: ContentCounts): string[] {
  return COUNT_FIELDS.flatMap((field) =>
    actual[field] === expected[field]
      ? []
      : [`${field}: expected ${expected[field]}, found ${actual[field]}`]
  );
}

/**
 * A link that names the demo's origin is left behind; a media address that is not under the
 * new site's own media origin is foreign. Returns one reason per problem, never the address.
 */
export function addressProblems(
  addresses: readonly string[],
  ownMediaOrigin: string,
  demoOrigin: string
): string[] {
  const problems: string[] = [];
  for (const address of addresses) {
    if (address.includes(demoOrigin)) problems.push('a link still names the demo origin');
    else if (address.includes('/content/') && !address.startsWith(ownMediaOrigin)) {
      problems.push('a media address is not under this site\'s media origin');
    }
  }
  return [...new Set(problems)];
}

/**
 * The only things a report may carry: counts and the upload map. Anything else passed in,
 * such as a key or a token, is dropped here, so it cannot be printed by mistake.
 */
export function reportFor(input: {
  counts: ContentCounts;
  uploads: ReadonlyMap<string, string>;
}): { counts: ContentCounts; uploads: Record<string, string> } {
  return {
    counts: { posts: input.counts.posts, pages: input.counts.pages, members: input.counts.members },
    uploads: Object.fromEntries(input.uploads),
  };
}

/** Runs the guard around the first write. Resolves only when every check passed. */
export async function runSiteImportGuard(deps: SiteImportDeps): Promise<void> {
  const state = await deps.state();
  if (state.members !== 0) {
    throw new SiteImportError('fresh-site', `the site already holds ${state.members} members`);
  }
  if (state.ownerSignedIn) {
    throw new SiteImportError('fresh-site', 'the owner has already signed in to this site');
  }
  if (await deps.markerExists()) {
    throw new SiteImportError('marker', 'an import was already started on this site');
  }

  await deps.writeMarker();
  await deps.importAll();

  const mismatches = countMismatches(deps.expected, await deps.countsAfter());
  if (mismatches.length > 0) {
    throw new SiteImportError('counts', mismatches.join('; '));
  }

  const problems = addressProblems(
    await deps.addressesAfter(),
    deps.ownMediaOrigin,
    deps.demoOrigin
  );
  if (problems.length > 0) {
    throw new SiteImportError('addresses', problems.join('; '));
  }
}
