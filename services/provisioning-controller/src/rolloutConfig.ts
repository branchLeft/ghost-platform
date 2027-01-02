import { isSiteSlug } from './validate.js';

/**
 * The site rollout's settings in the run configuration (`rollout`). Absent or `enabled: false` it
 * is off: nothing here is read, no host is asked, and the controller runs exactly as it did. With
 * `enabled: true` the sites are optional (see `sites`); each unusable setting is named
 * by its key (never by what it held) and the controller does not start.
 */
export interface RolloutConfig {
  /**
   * The site slugs, in the order they move, when the list is written. Absent, every paid tenant the
   * register holds moves, in register order (a paid tenant is one with a tier). Written, it is the
   * whole list and an empty one means the pass has nothing to do. Being created or moved, and being
   * erased, are read from the controller's own steps and the register; those sites are skipped.
   */
  readonly sites?: readonly string[];
  /**
   * The slugs an owner holds back: never moved, whether they came from `sites` or from the paid list.
   * Absent or empty holds none.
   */
  readonly holdSites?: readonly string[];
  /** The controller's own uid: the only user that may write the state file. */
  readonly controllerUid: number;
  /**
   * The absolute path of the textfile the pass's metrics are written to for node_exporter. Absent,
   * no metrics file is written and the pass runs as before.
   */
  readonly metricsFile?: string;
}

const KEYS = ['enabled', 'sites', 'holdSites', 'controllerUid', 'metricsFile'];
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
  let slugs: string[] | undefined;
  if (sites !== undefined) {
    if (!Array.isArray(sites) || !sites.every((s) => typeof s === 'string' && SLUG.test(s))) {
      problems.push('rollout.sites is not a list of site slugs');
    } else {
      slugs = sites as string[];
      if (new Set(slugs).size !== slugs.length) problems.push('rollout.sites names a site twice');
    }
  }
  const holds = raw['holdSites'];
  let held: string[] = [];
  if (holds !== undefined) {
    if (!Array.isArray(holds) || !holds.every((s) => typeof s === 'string' && isSiteSlug(s))) {
      problems.push('rollout.holdSites is not a list of site slugs');
    } else {
      held = holds as string[];
      if (new Set(held).size !== held.length) problems.push('rollout.holdSites names a site twice');
    }
  }
  const uid = raw['controllerUid'];
  if (!isWhole(uid, 0)) problems.push('rollout.controllerUid is not a whole uid');
  const metricsFile = raw['metricsFile'];
  if (
    metricsFile !== undefined &&
    (typeof metricsFile !== 'string' || !metricsFile.startsWith('/'))
  ) {
    problems.push('rollout.metricsFile is not an absolute path');
  }
  if (problems.length > 0) return undefined;
  return {
    ...(slugs !== undefined && { sites: slugs }),
    ...(held.length > 0 && { holdSites: held }),
    controllerUid: uid as number,
    ...(metricsFile !== undefined && { metricsFile: metricsFile as string }),
  };
}
