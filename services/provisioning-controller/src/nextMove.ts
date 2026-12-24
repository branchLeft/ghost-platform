/**
 * The decided table for one pass of the unattended Ghost upgrade (workspace#6140). A pure
 * function: no clock, no database, no network. The time and every reading are inputs, and the
 * same input always gives the same decision.
 *
 * "To" is the newest accepted release; "from" is the digest a move started from. Each listed site
 * is read once per pass (what it runs, its health) and the history of its move comes from the
 * step file. The rows of the table are the cases of `decide` below; `test/unit/rolloutTable.test.ts`
 * holds one case per row.
 */

export type HealthState = 'healthy' | 'unhealthy' | 'unknown';

/** Trouble with a site's own status in the rollout: a hold, a tenant being changed, or erased. */
export type TableStatus = 'ready' | 'held' | 'busy' | 'erased';

/**
 * A move not yet closed. `kind: 'move'`: the site runs `from` or `to`; `from` is the digest it
 * started from. `kind: 'back'`: a go-back of the move `from` -> `to`; the site is to return to
 * `from`. `at` is when the open step was written (epoch ms); `starts` counts the deploys of it.
 */
export interface OpenMove {
  readonly kind: 'move' | 'back';
  readonly from: string;
  readonly to: string;
  readonly releasedAt: number;
  readonly at: number;
  readonly starts: number;
}

export interface TableSite {
  readonly slug: string;
  readonly status: TableStatus;
  /** The digest the site runs, read this pass; null when it cannot be read. */
  readonly running: string | null;
  /** The health read this pass. */
  readonly health: HealthState;
  /** When the release of the digest it runs was released (epoch ms); 0 when no record says. */
  readonly runningReleasedAt: number;
  readonly open: OpenMove | null;
  /** Digests refused for this site. */
  readonly refused: readonly string[];
}

export interface TableRelease {
  readonly digest: string;
  readonly version: string;
  readonly releasedAt: number;
}

export interface TableSettings {
  /** The switch. Off means nothing to do. */
  readonly enabled: boolean;
  /** How long an unhealthy move is given before it goes back (ms). */
  readonly goBackAfterMs: number;
}

export interface DecideInput {
  readonly now: number;
  readonly release: TableRelease | null;
  /** The listed sites, in their order. */
  readonly sites: readonly TableSite[];
  readonly settings: TableSettings;
}

export type SkipReason =
  | 'held'
  | 'busy'
  | 'erased'
  | 'newer-release'
  | 'sick-or-unknown'
  | 'other-digest'
  | 'proof-unavailable';

export type StopReason = 'release-refused' | 'deploy-failed';

export const DEPLOY_ATTEMPTS = 3;

export type TableAction =
  | { readonly kind: 'nothing' }
  | { readonly kind: 'wait'; readonly site: string }
  | { readonly kind: 'move'; readonly site: string; readonly from: string; readonly digest: string }
  | {
      readonly kind: 'back';
      readonly site: string;
      readonly from: string;
      readonly digest: string;
      /** Whether the going-back step is written first (false when it was written before). */
      readonly record: boolean;
    };

export interface Decision {
  readonly stop: { readonly reason: StopReason; readonly site: string | null } | null;
  readonly action: TableAction;
  /** Moves closed this pass, each written first: healthy, or sent-back. */
  readonly closes: readonly { readonly slug: string; readonly result: 'healthy' | 'sent-back' }[];
  readonly skipped: readonly { readonly slug: string; readonly reason: SkipReason }[];
}

const NOTHING: Decision = { stop: null, action: { kind: 'nothing' }, closes: [], skipped: [] };

/** The decision for one pass. The table's rows, in the order a site is read. */
export function decide(input: DecideInput): Decision {
  const { now, release, sites, settings } = input;
  if (!settings.enabled || release === null || sites.length === 0) return NOTHING;

  const closes: { slug: string; result: 'healthy' | 'sent-back' }[] = [];
  const skipped: { slug: string; reason: SkipReason }[] = [];
  let stop: Decision['stop'] = null;
  const setStop = (reason: StopReason, site: string | null): void => {
    if (stop === null) stop = { reason, site };
  };
  let back: TableAction | null = null;
  let redeploy: TableAction | null = null;
  let waitSite: string | null = null;
  let firstCandidate: { slug: string; running: string } | null = null;
  let firstOpen: string | null = null;

  if (sites.some((s) => s.refused.includes(release.digest))) setStop('release-refused', null);

  for (const site of sites) {
    if (site.status !== 'ready') {
      skipped.push({
        slug: site.slug,
        reason: site.status === 'held' ? 'held' : site.status === 'busy' ? 'busy' : 'erased',
      });
      continue;
    }
    const open = site.open;
    if (open === null) {
      if (site.running === null) {
        skipped.push({ slug: site.slug, reason: 'sick-or-unknown' });
      } else if (site.running === release.digest) {
        // Runs the release: nothing to do. A sickness later is monitoring's, never a go-back.
      } else if (site.runningReleasedAt > release.releasedAt) {
        skipped.push({ slug: site.slug, reason: 'newer-release' });
      } else if (site.health !== 'healthy') {
        skipped.push({ slug: site.slug, reason: 'sick-or-unknown' });
      } else if (firstCandidate === null) {
        firstCandidate = { slug: site.slug, running: site.running };
      }
      continue;
    }

    if (open.kind === 'back') {
      // A go-back in progress: back to `from` on every pass, never forward. Stopped until a newer release.
      setStop('release-refused', site.slug);
      firstOpen ??= site.slug;
      if (site.running === open.from) {
        if (site.health === 'healthy') closes.push({ slug: site.slug, result: 'sent-back' });
        else firstOpen = site.slug;
        continue;
      }
      back ??= {
        kind: 'back',
        site: site.slug,
        from: site.running ?? open.to,
        digest: open.from,
        record: false,
      };
      continue;
    }

    // An open move.
    firstOpen ??= site.slug;
    if (site.running === open.from) {
      if (open.starts < DEPLOY_ATTEMPTS) {
        redeploy ??= { kind: 'move', site: site.slug, from: open.from, digest: open.to };
      } else {
        setStop('deploy-failed', site.slug);
      }
      continue;
    }
    if (site.running === open.to || site.running === null) {
      const readable = site.running !== null;
      if (readable && site.health === 'healthy') {
        closes.push({ slug: site.slug, result: 'healthy' });
        continue;
      }
      if (now - open.at < settings.goBackAfterMs) {
        waitSite ??= site.slug;
        continue;
      }
      back ??= { kind: 'back', site: site.slug, from: open.to, digest: open.from, record: true };
      setStop('release-refused', site.slug);
      continue;
    }
    skipped.push({ slug: site.slug, reason: 'other-digest' });
  }

  const remaining = sites.filter((s) => s.open !== null && !closes.some((c) => c.slug === s.slug));
  const anyOpenLeft = remaining.length > 0;
  if (anyOpenLeft && firstOpen === null) firstOpen = remaining[0]?.slug ?? null;

  let action: TableAction = { kind: 'nothing' };
  if (back !== null) {
    action = back;
  } else if (stop === null && redeploy !== null) {
    action = redeploy;
  } else if (waitSite !== null || (anyOpenLeft && firstCandidate !== null)) {
    action = { kind: 'wait', site: waitSite ?? firstOpen ?? '' };
  } else if (stop === null && firstCandidate !== null && !anyOpenLeft) {
    action = {
      kind: 'move',
      site: firstCandidate.slug,
      from: firstCandidate.running,
      digest: release.digest,
    };
  }
  return { stop, action, closes, skipped };
}
