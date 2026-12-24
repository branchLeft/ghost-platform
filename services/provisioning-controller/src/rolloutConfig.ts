/**
 * The site rollout's settings in the run configuration (`rollout`). Absent or `enabled: false` it
 * is off: nothing here is read, no host is asked, and the controller runs exactly as it did. With
 * `enabled: true` the sites are required, in the order they move; each unusable setting is named
 * by its key (never by what it held) and the controller does not start.
 */
export interface RolloutConfig {
  /** The site slugs, in the order they move. Empty means the pass has nothing to do. */
  readonly sites: readonly string[];
  /** The controller's own uid: the only user that may write the state file. */
  readonly controllerUid: number;
  /** How long a site runs after its move before the next one may move (ms). */
  readonly waitMs: number;
  /** The longest age of a health answer that still counts as fresh (ms). */
  readonly maxHealthAgeMs: number;
}

/** Defaults for the two timings, used when the configuration leaves them out. */
export const DEFAULT_WAIT_MS = 15 * 60 * 1000;
export const DEFAULT_MAX_HEALTH_AGE_MS = 10 * 60 * 1000;

const KEYS = ['enabled', 'sites', 'controllerUid', 'waitMs', 'maxHealthAgeMs'];
const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const isWhole = (v: unknown, min: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min;

/** `undefined` when the switch is off. Problems are appended, one per setting, each naming its key. */
export function parseRolloutConfig(raw: unknown, problems: string[]): RolloutConfig | undefined {
  if (!isRecord(raw)) {
    problems.push('rollout is not an object');
    return undefined;
  }
  const unknown = Object.keys(raw).filter((k) => !KEYS.includes(k));
  if (unknown.length > 0) problems.push(`rollout has unknown keys: ${unknown.join(', ')}`);
  const enabled = raw['enabled'];
  if (enabled !== undefined && typeof enabled !== 'boolean') {
    problems.push('rollout.enabled is not true or false');
    return undefined;
  }
  if (enabled !== true) return undefined;

  const sites = raw['sites'];
  let slugs: string[] = [];
  if (!Array.isArray(sites) || !sites.every((s) => typeof s === 'string' && SLUG.test(s))) {
    problems.push('rollout.sites is not a list of site slugs');
  } else {
    slugs = sites as string[];
    if (new Set(slugs).size !== slugs.length) problems.push('rollout.sites names a site twice');
  }
  const uid = raw['controllerUid'];
  if (!isWhole(uid, 0)) problems.push('rollout.controllerUid is not a whole uid');
  const waitMs = raw['waitMs'] ?? DEFAULT_WAIT_MS;
  if (!isWhole(waitMs, 0)) problems.push('rollout.waitMs is not a whole number of milliseconds');
  const maxHealthAgeMs = raw['maxHealthAgeMs'] ?? DEFAULT_MAX_HEALTH_AGE_MS;
  if (!isWhole(maxHealthAgeMs, 0)) {
    problems.push('rollout.maxHealthAgeMs is not a whole number of milliseconds');
  }
  if (problems.length > 0) return undefined;
  return {
    sites: slugs,
    controllerUid: uid as number,
    waitMs: waitMs as number,
    maxHealthAgeMs: maxHealthAgeMs as number,
  };
}
