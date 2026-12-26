/**
 * The decided table for one pass of the unattended Ghost upgrade (workspace#6140). A pure
 * function: no clock, no database, no network. The time and every reading are inputs, and the
 * same input always gives the same decision.
 *
 * "To" is the newest accepted release; "from" is the digest a move started from. Each listed site
 * is read once per pass (what it runs, its health) and the history of its move comes from the
 * step file. A site left off the list is never read here: taking it off the list is how an owner
 * holds it. `test/unit/rolloutTable.test.ts` holds one case per row of the table.
 */

export type HealthState = 'healthy' | 'unhealthy' | 'unknown';

/**
 * A site's own status: being created or moved (`busy`), or erased. Read from the controller's own
 * steps and the register.
 */
export type TableStatus = 'ready' | 'busy' | 'erased';

/**
 * A move not yet closed. `kind: 'move'`: the site runs `from` or `to`; `from` is the digest it
 * started from. `kind: 'back'`: a go-back of the move `from` -> `to`; the site is to return to
 * `from`. `at` is when the open step was written (epoch ms); `deployedAt` when its deploy returned
 * well (null until the controller has written it); `starts` counts the deploys of the move.
 */
export interface OpenMove {
  readonly kind: 'move' | 'back';
  readonly from: string;
  readonly to: string;
  readonly releasedAt: number;
  readonly at: number;
  readonly deployedAt: number | null;
  readonly starts: number;
}

export interface TableSite {
  readonly slug: string;
  readonly status: TableStatus;
  /** The digest the site runs, read this pass; null when it cannot be read. */
  readonly running: string | null;
  /** The health read this pass. */
  readonly health: HealthState;
  /**
   * When the release of the digest it runs was released (epoch ms); null when no record says
   * what that digest is.
   */
  readonly runningReleasedAt: number | null;
  readonly open: OpenMove | null;
  /** Digests refused for this site. */
  readonly refused: readonly string[];
}

export interface TableRelease {
  readonly digest: string;
  readonly version: string;
  readonly releasedAt: number;
  /**
   * The digests proven to start and work on a database this release migrated. A site moves by
   * itself only from one of these. Empty: no site moves by itself.
   */
  readonly goesBackTo: readonly string[];
}

export interface TableSettings {
  /** The switch. Off means nothing to do. */
  readonly enabled: boolean;
  /** How long an unhealthy move, or a going-back that is sick, is given before the rule stops or goes back (ms). */
  readonly goBackAfterMs: number;
}

export interface DecideInput {
  /**
   * The newest accepted release, or null when none can be read. Null changes nothing about a site
   * that has a move open: a going-back never needs a new release. It only means no move is offered.
   */
  readonly now: number;
  readonly release: TableRelease | null;
  /** The listed sites, in their order. */
  readonly sites: readonly TableSite[];
  readonly settings: TableSettings;
  /**
   * True when the history holds this release back (`releasesHeldBack` in `siteRollout.ts`, the one
   * derivation): it went sick somewhere, listed or not, erased or not. It moves no site until a newer
   * release exists.
   */
  readonly heldBack: boolean;
}

export type SkipReason =
  | 'busy'
  | 'erased'
  | 'newer-release'
  | 'sick-or-unknown'
  | 'sick'
  | 'unknown-image'
  | 'no-way-back'
  | 'proof-unavailable'
  | 'from-unproven'
  | 'no-backup';

export type StopReason =
  | 'release-refused'
  | 'deploy-failed'
  | 'unexpected-image'
  | 'sent-back-sick'
  | 'go-back-unavailable'
  | 'move-too-long';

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
  /** Moves closed this pass, each written first: healthy, sent-back, or erased (the site was erased while its move was open). */
  readonly closes: readonly {
    readonly slug: string;
    readonly result: 'healthy' | 'sent-back' | 'erased' | 'abandoned';
  }[];
  readonly skipped: readonly { readonly slug: string; readonly reason: SkipReason }[];
  /** True when no site may move by itself and each that could was skipped for `no-way-back`. */
  readonly waiting: boolean;
  /** The site whose open step gets its `deployedAt` written now (the deploy ended before the controller stopped), or null. */
  readonly stamp: string | null;
}

const NOTHING: Decision = {
  stop: null,
  action: { kind: 'nothing' },
  closes: [],
  skipped: [],
  stamp: null,
  waiting: false,
};

/** The decision for one pass. The table's rows, in the order a site is read. */
export function decide(input: DecideInput): Decision {
  const { now, release, sites, settings, heldBack } = input;
  if (!settings.enabled || sites.length === 0) return NOTHING;
  // With no release, no site is offered a move; open moves are still read, and a going-back never
  // needs the newest release, so they go on as usual.
  const target = release?.digest ?? '';
  const limit = settings.goBackAfterMs;

  const closes: { slug: string; result: 'healthy' | 'sent-back' | 'erased' | 'abandoned' }[] = [];
  const skipped: { slug: string; reason: SkipReason }[] = [];
  let stop = null as Decision['stop'];
  const setStop = (reason: StopReason, site: string | null): void => {
    if (stop === null) stop = { reason, site };
  };
  let stamp: string | null = null;
  let back: TableAction | null = null;
  let redeploy: TableAction | null = null;
  let waitSite: string | null = null;
  let firstCandidate: { slug: string; running: string } | null = null;
  let firstOpen: string | null = null;
  let noWayBack = false;
  // The sites a row is waiting on inside its own limit: their clock is the deploy's, not the move's.
  const waitingSites = new Set<string>();

  // A release refused for a listed site moves no site. The release held back by the history (any
  // site, listed or not) is checked after the rows, so a stop that names a site keeps its name.
  if (release !== null && sites.some((s) => s.refused.includes(target)))
    setStop('release-refused', null);

  for (const site of sites) {
    if (site.status !== 'ready') {
      // An erased site's open move is closed for good; the others go on.
      if (site.status === 'erased' && site.open !== null)
        closes.push({ slug: site.slug, result: 'erased' });
      skipped.push({ slug: site.slug, reason: site.status === 'busy' ? 'busy' : 'erased' });
      continue;
    }
    let open = site.open;
    if (
      open !== null &&
      open.kind === 'move' &&
      open.starts >= DEPLOY_ATTEMPTS &&
      site.running === open.from &&
      release !== null &&
      release.digest !== open.to &&
      release.releasedAt > open.releasedAt
    ) {
      // Deployed out of attempts, and a newer release is there: the old move is abandoned and the
      // site is an ordinary candidate for the newer one, instead of a stop for ever.
      closes.push({ slug: site.slug, result: 'abandoned' });
      open = null;
    }
    if (open === null) {
      // No release to offer: a site with no move open is left as it is this pass.
      if (release === null) continue;
      if (site.running === null) {
        skipped.push({ slug: site.slug, reason: 'sick-or-unknown' });
      } else if (site.running === target) {
        // Runs the release. Healthy: nothing to do. Sick: skipped; a sickness later is never a go-back.
        if (site.health !== 'healthy') skipped.push({ slug: site.slug, reason: 'sick' });
      } else if (release.goesBackTo.includes(site.running)) {
        // Proven by the signed list: an older one, whatever its date. The dates play no part here.
        if (site.health !== 'healthy') {
          skipped.push({ slug: site.slug, reason: 'sick-or-unknown' });
        } else if (firstCandidate === null) {
          firstCandidate = { slug: site.slug, running: site.running };
        }
      } else if (site.runningReleasedAt === null) {
        // Not on the list and no record of its own: the word says so; it never moves.
        skipped.push({ slug: site.slug, reason: 'unknown-image' });
      } else if (site.runningReleasedAt > release.releasedAt) {
        // Not on the list, but a signed record of its own is newer: skipped, and not waiting.
        skipped.push({ slug: site.slug, reason: 'newer-release' });
      } else if (site.health !== 'healthy') {
        skipped.push({ slug: site.slug, reason: 'sick-or-unknown' });
      } else {
        // Not proven to work on the migrated database: never moved by itself.
        skipped.push({ slug: site.slug, reason: 'no-way-back' });
        noWayBack = true;
      }
      continue;
    }

    firstOpen ??= site.slug;
    if (open.kind === 'back') {
      if (site.running === open.from) {
        if (site.health === 'healthy') {
          closes.push({ slug: site.slug, result: 'sent-back' });
          setStop('release-refused', site.slug);
        } else {
          // Sick after the go-back: given the limit from when the deploy ended, then stopped for a person.
          const clock = open.deployedAt ?? now;
          if (open.deployedAt === null) stamp = site.slug;
          if (now - clock < limit) {
            waitSite ??= site.slug;
            waitingSites.add(site.slug);
          } else {
            setStop('sent-back-sick', site.slug);
          }
        }
        continue;
      }
      if (site.running === open.to || site.running === null) {
        // A go-back in progress: back to `from` on every pass, never forward. Stopped until a newer release.
        back ??= {
          kind: 'back',
          site: site.slug,
          from: site.running ?? open.to,
          digest: open.from,
          record: false,
        };
        setStop('release-refused', site.slug);
        continue;
      }
      setStop('unexpected-image', site.slug);
      continue;
    }

    // An open move.
    if (site.running === open.from) {
      if (open.starts < DEPLOY_ATTEMPTS) {
        redeploy ??= { kind: 'move', site: site.slug, from: open.from, digest: open.to };
      } else {
        setStop('deploy-failed', site.slug);
      }
      continue;
    }
    if (site.running === null) {
      // Cannot be read: given the limit from when the deploy ended (or the step, if it never did).
      const clock = open.deployedAt ?? open.at;
      if (now - clock < limit) {
        waitSite ??= site.slug;
        waitingSites.add(site.slug);
      } else {
        back ??= { kind: 'back', site: site.slug, from: open.to, digest: open.from, record: true };
        setStop('release-refused', site.slug);
      }
      continue;
    }
    if (site.running === open.to) {
      if (site.health === 'healthy') {
        closes.push({ slug: site.slug, result: 'healthy' });
        continue;
      }
      // Not healthy: the limit counts from when the deploy ended; a deploy that ended but was not written gets written now.
      const clock = open.deployedAt ?? now;
      if (open.deployedAt === null) stamp = site.slug;
      if (now - clock < limit) {
        waitSite ??= site.slug;
        waitingSites.add(site.slug);
        continue;
      }
      back ??= { kind: 'back', site: site.slug, from: open.to, digest: open.from, record: true };
      setStop('release-refused', site.slug);
      continue;
    }
    setStop('unexpected-image', site.slug);
  }

  // Every open row (forward or going back, on any site, whatever its state) past the limit is stopped:
  // nothing else counts its attempts or its sickness, so it would say moving for good. The clock is
  // the one the rows use: from the end of the deploy, or from the step when that was never written.
  // A row that closed, or waits inside its own limit, is not this. A stop a row already named keeps
  // its name (setStop keeps the first stop), and a stop is never cleared.
  for (const site of sites) {
    const open = site.open;
    if (open === null) continue;
    if (closes.some((c) => c.slug === site.slug)) continue;
    if (waitingSites.has(site.slug)) continue;
    // Past the limit is strictly longer than it; at the limit exactly, the rows still have their say.
    if (now - (open.deployedAt ?? open.at) <= limit) continue;
    setStop('move-too-long', site.slug);
  }

  const remaining = sites.filter((s) => s.open !== null && !closes.some((c) => c.slug === s.slug));
  const anyOpenLeft = remaining.length > 0;
  // The release the history holds back moves no site, listed or not, erased or not. While a listed
  // site's own going-back is still open (a wait the rows name), the other sites wait with it, and the
  // stop comes when that site is closed: a sent-back, or an erasure, which is what this check then sees.
  if (release !== null && heldBack && !anyOpenLeft) setStop('release-refused', null);
  if (anyOpenLeft && firstOpen === null) firstOpen = remaining[0]?.slug ?? null;

  let action: TableAction = { kind: 'nothing' };
  if (stop?.reason === 'unexpected-image') {
    action = { kind: 'nothing' };
  } else if (back !== null) {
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
      digest: target,
    };
  }
  const waiting =
    noWayBack &&
    firstCandidate === null &&
    stop === null &&
    action.kind === 'nothing' &&
    !anyOpenLeft;
  return { stop, action, closes, skipped, stamp, waiting };
}
