/**
 * The rule that decides what happens next on one pass, when a new Ghost release exists: move a
 * site, wait, go back, stop, or do nothing. A pure function. It reads no clock, no database and no
 * network: the time is an input, and the same input always gives the same answer.
 *
 * Sites are in their order; our own test site is first. One site moves at a time. The next site
 * moves only when every site before it runs the release, its wait has passed, and a fresh healthy
 * answer was given after the move. A site unhealthy after its move goes back once; the release is
 * then refused for every site until a newer release exists.
 */

export const HEALTH_STATES = ['healthy', 'unhealthy', 'unknown'] as const;
export type HealthState = (typeof HEALTH_STATES)[number];

/** The last health answer a site gave, and when it gave it (epoch ms; null when none). */
export interface HealthAnswer {
  readonly state: HealthState;
  readonly at: number | null;
}

export interface SiteState {
  readonly slug: string;
  /** The image digest the site runs now. */
  readonly digest: string;
  /** The digest the site ran before its last move; null when there is none to go back to. */
  readonly previousDigest: string | null;
  /** When the site was last moved (epoch ms). A site never moved reads 0. */
  readonly movedAt: number;
  /** When the release of the digest the site runs was released (epoch ms). */
  readonly runningReleasedAt: number;
  readonly health: HealthAnswer;
  /** An owner's hold: the controller never moves or sends back a held site. */
  readonly held: boolean;
  /** Digests this site was sent back from. The release of one of them is never tried again. */
  readonly refusedDigests: readonly string[];
}

export interface Release {
  readonly digest: string;
  readonly version: string;
  /** When the release was released (epoch ms). */
  readonly releasedAt: number;
}

export interface NextMoveSettings {
  /** The switch. Off means nothing to do, whatever the sites say. */
  readonly enabled: boolean;
  /** How long each site runs after its move before the next site may move (ms). */
  readonly waitMs: number;
  /** The longest age of a health answer that still counts as fresh (ms). */
  readonly maxHealthAgeMs: number;
}

export interface NextMoveInput {
  /** The time of this pass (epoch ms). */
  readonly now: number;
  /** The newest accepted release, or null when there is none. */
  readonly release: Release | null;
  readonly sites: readonly SiteState[];
  readonly settings: NextMoveSettings;
}

export const STOP_REASONS = [
  'bad-settings',
  'duplicate-site',
  'held',
  'release-refused',
  'release-older-than-running',
  'health-limit',
  'no-previous-digest',
] as const;
export type StopReason = (typeof STOP_REASONS)[number];

/**
 * Exactly one of: nothing to do; move a site to a digest; wait until a time, for a site; go a site
 * back to its previous digest; stopped, with the reason (and the site it concerns, or null).
 */
export type NextMove =
  | { readonly kind: 'nothing' }
  | { readonly kind: 'move'; readonly site: string; readonly digest: string }
  | { readonly kind: 'wait'; readonly site: string; readonly until: number }
  | { readonly kind: 'back'; readonly site: string; readonly digest: string }
  | { readonly kind: 'stop'; readonly reason: StopReason; readonly site: string | null };

const NOTHING: NextMove = { kind: 'nothing' };

function stop(reason: StopReason, site: string | null = null): NextMove {
  return { kind: 'stop', reason, site };
}

function validSettings(settings: NextMoveSettings): boolean {
  return (
    Number.isFinite(settings.waitMs) &&
    settings.waitMs >= 0 &&
    Number.isFinite(settings.maxHealthAgeMs) &&
    settings.maxHealthAgeMs >= 0
  );
}

/** Unhealthy, and the answer is after this site's move: the one case that sends a site back. */
function unhealthyAfterMove(site: SiteState): boolean {
  return (
    site.health.state === 'unhealthy' && site.health.at !== null && site.health.at >= site.movedAt
  );
}

/**
 * Healthy, given after this site's move, no older than the limit, and not in the future. Unknown
 * and stale health are never healthy.
 */
function freshHealthyAfterMove(site: SiteState, now: number, maxAgeMs: number): boolean {
  const at = site.health.at;
  return (
    site.health.state === 'healthy' &&
    at !== null &&
    at >= site.movedAt &&
    at <= now &&
    now - at <= maxAgeMs
  );
}

function goBack(site: SiteState, held: boolean): NextMove {
  if (held) return stop('held', site.slug);
  if (site.previousDigest === null || site.previousDigest === site.digest) {
    return stop('no-previous-digest', site.slug);
  }
  return { kind: 'back', site: site.slug, digest: site.previousDigest };
}

/**
 * The answer for one pass. The checks run in this order, and the first that applies decides:
 * the switch; the settings; no sites; a repeated site; no release; a refused release; a release
 * older than a site runs; the sites already on the release (only a sick last site is acted on);
 * the next site held; the first site (it moves at once); then the site before the next one: back
 * when unhealthy after its move, wait while its wait runs, move when healthy fresh after its move,
 * else wait for the health limit and stop when that passes.
 */
export function nextMove(input: NextMoveInput): NextMove {
  const { now, release, sites, settings } = input;
  if (!settings.enabled) return NOTHING;
  if (!validSettings(settings)) return stop('bad-settings');
  if (sites.length === 0) return NOTHING;

  const seen = new Set<string>();
  for (const site of sites) {
    if (seen.has(site.slug)) return stop('duplicate-site', site.slug);
    seen.add(site.slug);
  }
  if (release === null) return NOTHING;

  const target = release.digest;
  if (sites.some((site) => site.refusedDigests.includes(target))) {
    return stop('release-refused');
  }
  const older = sites.find((site) => release.releasedAt < site.runningReleasedAt);
  if (older !== undefined) return stop('release-older-than-running', older.slug);

  const next = sites.findIndex((site) => site.digest !== target);
  if (next === -1) {
    // Every site runs the release: nothing moves next. Only a sick last site goes back.
    const last = sites[sites.length - 1];
    if (last !== undefined && unhealthyAfterMove(last)) return goBack(last, last.held);
    return NOTHING;
  }

  const moving = sites[next];
  if (moving === undefined) return NOTHING;
  if (moving.held) return stop('held', moving.slug);
  if (next === 0) return { kind: 'move', site: moving.slug, digest: target };

  const before = sites[next - 1];
  if (before === undefined) return NOTHING;
  if (unhealthyAfterMove(before)) return goBack(before, before.held);

  const waitEnds = before.movedAt + settings.waitMs;
  if (now < waitEnds) return { kind: 'wait', site: before.slug, until: waitEnds };
  if (freshHealthyAfterMove(before, now, settings.maxHealthAgeMs)) {
    return { kind: 'move', site: moving.slug, digest: target };
  }
  const limit = waitEnds + settings.maxHealthAgeMs;
  if (now > limit) return stop('health-limit', before.slug);
  return { kind: 'wait', site: before.slug, until: limit };
}
