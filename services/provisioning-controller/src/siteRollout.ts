import { stat } from 'node:fs/promises';
import type { ImageMove, StateRecord, StateStore } from './executePorts.js';
import {
  nextMove,
  type HealthState,
  type NextMoveSettings,
  type Release,
  type SiteState,
  type StopReason,
} from './nextMove.js';

/**
 * One pass of the rollout that moves each listed site to the newest accepted Ghost release, one
 * site at a time, through `nextMove`. What a site runs is READ from its host on every pass (the
 * `running=` line of its status reply); what must be remembered (a move started, a move seen
 * healthy, a digest refused for a site) is written as an `image-move` step record, synced before
 * the deploy call that it describes. A pass does at most one action and never waits inside itself.
 */

const DIGEST = /^sha256:[0-9a-f]{64}$/;
/** The approval id the rollout's records carry: the rollout has no approval of its own. */
export const ROLLOUT_APPROVAL = 'site-rollout';

/** Reasons this pass stops for a person, in addition to `nextMove`'s own stop reasons. */
export const ROLLOUT_STOPS = [
  'state-file-shared',
  'state-unreadable',
  'bad-move-record',
  'unrecorded-running-digest',
  'running-unknown',
  'running-unknown-limit',
  'sent-back-unhealthy',
  'no-first-digest',
  'pass-error',
] as const;
export type RolloutStop = (typeof ROLLOUT_STOPS)[number] | StopReason;

export interface RolloutSite {
  readonly slug: string;
  /** The tenant id the first deploy's step record is keyed by. */
  readonly tenantId: string;
  /** The digest the site runs before any rollout move (the register's). Absent: the pass stops for it. */
  readonly firstDigest?: string;
}

/** The host's answers. `status` rejects when the host does not answer; `deploy` resolves on any exit code. */
export interface RolloutHost {
  status(slug: string): Promise<string>;
  deploy(slug: string, digest: string): Promise<void>;
}

export interface RolloutPorts {
  readonly host: RolloutHost;
  readonly state: StateStore;
  /** An ISO 8601 instant. */
  readonly now: () => string;
  /** The newest accepted release, or null. The one argument that carries the release. */
  readonly newestRelease: () => Promise<Release | null>;
  /** Why this controller may not be the state file's only writer, or undefined when it may. */
  readonly writerProblem: () => Promise<string | undefined>;
}

export interface RolloutInput {
  readonly now: number;
  readonly sites: readonly RolloutSite[];
  readonly settings: NextMoveSettings;
}

export type RolloutResult =
  | { readonly kind: 'idle' }
  | { readonly kind: 'wait'; readonly site: string }
  | {
      readonly kind: 'moved';
      readonly site: string;
      readonly from: string;
      readonly digest: string;
    }
  | {
      readonly kind: 'sent-back';
      readonly site: string;
      readonly from: string;
      readonly digest: string;
    }
  | { readonly kind: 'stop'; readonly reason: RolloutStop; readonly site: string | null };

export interface SiteAnswer {
  readonly health: HealthState;
  /** The digest the site runs, or null when the host did not say one. */
  readonly running: string | null;
}

/**
 * Reads the `health=` and `running=` lines of a status reply. Exactly one of each is an answer;
 * a missing or repeated line, or any value off the list, is unknown: never healthy.
 */
export function parseSiteStatus(stdout: string): SiteAnswer {
  const lines = stdout.split('\n').map((line) => line.replace(/\r$/, ''));
  const healthValues = lines.filter((l) => l.startsWith('health=')).map((l) => l.slice(7));
  const runningValues = lines.filter((l) => l.startsWith('running=')).map((l) => l.slice(8));
  const one = healthValues.length === 1 ? healthValues[0] : undefined;
  const health: HealthState =
    one === 'healthy' ? 'healthy' : one === 'unhealthy' ? 'unhealthy' : 'unknown';
  const only = runningValues.length === 1 ? runningValues[0] : undefined;
  const running = only !== undefined && DIGEST.test(only) ? only : null;
  return { health, running };
}

/** Accepts exactly the shape this module writes; anything else is an unknown shape. */
function moveShape(value: unknown): ImageMove | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  if (Object.keys(v).sort().join(',') !== 'from,releasedAt,result,slug,to') return undefined;
  if (typeof v['slug'] !== 'string' || v['slug'] === '') return undefined;
  if (typeof v['from'] !== 'string' || !DIGEST.test(v['from'])) return undefined;
  if (typeof v['to'] !== 'string' || !DIGEST.test(v['to']) || v['to'] === v['from'])
    return undefined;
  if (typeof v['releasedAt'] !== 'number' || !Number.isFinite(v['releasedAt'])) return undefined;
  if (v['result'] !== 'started' && v['result'] !== 'healthy' && v['result'] !== 'sent-back') {
    return undefined;
  }
  return v as unknown as ImageMove;
}

interface LastMove {
  readonly from: string;
  readonly to: string;
  readonly releasedAt: number;
  readonly result: ImageMove['result'];
  /** The record's time (epoch ms). */
  readonly at: number;
}

export interface SiteHistory {
  last: LastMove | null;
  /** Digests refused for this site: each a `sent-back` record's `from`. */
  readonly refused: string[];
  /** The release time of each digest the site has run (its first digest: its first deploy). */
  readonly releasedAt: Map<string, number>;
}

export type Fold =
  | { readonly ok: true; readonly sites: Map<string, SiteHistory> }
  | { readonly ok: false; readonly reason: 'bad-move-record'; readonly site: string | null };

/**
 * Folds the history for the listed sites. The first digest's release time is the site's first
 * deploy record (0 when the history has none, so a site with no records is never refused for it).
 * A record with an unknown shape, or on the wrong event, stops the fold: the rollout runs nothing.
 */
export function foldHistory(records: readonly StateRecord[], sites: readonly RolloutSite[]): Fold {
  const out = new Map<string, SiteHistory>();
  for (const site of sites) {
    const firstDeploy = records.find(
      (r) => r.key === `${site.tenantId}/first-deploy` && r.event === 'complete'
    );
    const at = firstDeploy === undefined ? NaN : Date.parse(firstDeploy.at);
    out.set(site.slug, {
      last: null,
      refused: [],
      releasedAt: new Map(
        site.firstDigest === undefined ? [] : [[site.firstDigest, Number.isFinite(at) ? at : 0]]
      ),
    });
  }
  for (const r of records) {
    if (r.imageMove === undefined) continue;
    const move = moveShape(r.imageMove);
    const at = Date.parse(r.at);
    if (move === undefined || r.event !== 'image-move' || !Number.isFinite(at)) {
      const named = (r.imageMove as { slug?: unknown }).slug;
      return {
        ok: false,
        reason: 'bad-move-record',
        site: typeof named === 'string' ? named : null,
      };
    }
    const history = out.get(move.slug);
    if (history === undefined) continue;
    history.last = {
      from: move.from,
      to: move.to,
      releasedAt: move.releasedAt,
      result: move.result,
      at,
    };
    if (move.result === 'sent-back') history.refused.push(move.from);
    if (move.result === 'healthy') history.releasedAt.set(move.to, move.releasedAt);
  }
  return { ok: true, sites: out };
}

/**
 * The state file must have one writer, this controller's user, and no one else may write it. A
 * missing file is no problem: it is created by the first record.
 */
export function soleWriterProblem(
  file: { uid: number; mode: number },
  ownUid: number
): string | undefined {
  if (file.uid !== ownUid) return 'the state file is not owned by the controller user';
  if ((file.mode & 0o022) !== 0) return 'the state file is writable by group or others';
  return undefined;
}

export async function stateFileWriterProblem(
  path: string,
  ownUid: number
): Promise<string | undefined> {
  try {
    const info = await stat(path);
    return soleWriterProblem({ uid: info.uid, mode: info.mode }, ownUid);
  } catch (e) {
    if ((e as { code?: string }).code === 'ENOENT') return undefined;
    return 'the state file cannot be checked';
  }
}

/** One rollout pass: at most one action, chosen by `nextMove`, or the reason it stops. */
export async function runRolloutPass(
  input: RolloutInput,
  ports: RolloutPorts
): Promise<RolloutResult> {
  const { now, sites, settings } = input;
  const idle: RolloutResult = { kind: 'idle' };
  if (!settings.enabled || sites.length === 0) return idle;

  const problem = await ports.writerProblem();
  if (problem !== undefined) return { kind: 'stop', reason: 'state-file-shared', site: null };

  let records: readonly StateRecord[];
  try {
    records = await ports.state.readAll();
  } catch {
    return { kind: 'stop', reason: 'state-unreadable', site: null };
  }
  const unnamed = sites.find((site) => site.firstDigest === undefined);
  if (unnamed !== undefined) return { kind: 'stop', reason: 'no-first-digest', site: unnamed.slug };
  const fold = foldHistory(records, sites);
  if (!fold.ok) return { kind: 'stop', reason: fold.reason, site: fold.site };

  const release = await ports.newestRelease();
  if (release === null) return idle;

  const record = async (move: ImageMove): Promise<void> => {
    await ports.state.append({
      at: ports.now(),
      approvalId: ROLLOUT_APPROVAL,
      event: 'image-move',
      imageMove: move,
    });
  };
  const stop = (reason: RolloutStop, site: string | null): RolloutResult => ({
    kind: 'stop',
    reason,
    site,
  });

  const states: SiteState[] = [];
  for (const site of sites) {
    const history = fold.sites.get(site.slug);
    if (history === undefined) return stop('bad-move-record', site.slug);
    let answer: SiteAnswer;
    try {
      answer = parseSiteStatus(await ports.host.status(site.slug));
    } catch {
      answer = { health: 'unknown', running: null };
    }
    const last = history.last;
    if (answer.running === null) {
      // Unknown is never healthy: wait for the answer until the limit, then stop for a person.
      if (last === null) return stop('running-unknown', site.slug);
      if (now > last.at + settings.waitMs + settings.maxHealthAgeMs) {
        return stop('running-unknown-limit', site.slug);
      }
      return { kind: 'wait', site: site.slug };
    }
    const running = answer.running;
    const health = answer.health;
    // A digest seen running is known when a healthy move records it, or when it is the target of a
    // started move (reconciled below). Any other digest is one no record says this controller ran.
    const startedTarget = last !== null && last.result === 'started' && running === last.to;
    if (!history.releasedAt.has(running) && !startedTarget) {
      return stop('unrecorded-running-digest', site.slug);
    }

    if (last !== null && last.result === 'started') {
      if (running === last.to) {
        // The deploy took: the new digest is seen healthy, and the move is recorded as such.
        if (health === 'healthy') {
          await record({
            slug: site.slug,
            from: last.from,
            to: last.to,
            releasedAt: last.releasedAt,
            result: 'healthy',
          });
          history.last = { ...last, result: 'healthy' };
          history.releasedAt.set(last.to, last.releasedAt);
        }
      } else if (running === last.from) {
        // The old digest runs after our move: the host put it back itself. Refuse the new one.
        if (health === 'healthy') {
          await record({
            slug: site.slug,
            from: last.to,
            to: last.from,
            releasedAt: last.releasedAt,
            result: 'sent-back',
          });
          history.refused.push(last.to);
          history.last = {
            from: last.to,
            to: last.from,
            releasedAt: last.releasedAt,
            result: 'sent-back',
            at: now,
          };
        } else if (now > last.at + settings.waitMs + settings.maxHealthAgeMs) {
          return stop('health-limit', site.slug);
        } else {
          return { kind: 'wait', site: site.slug };
        }
      } else {
        return stop('unrecorded-running-digest', site.slug);
      }
    }

    const current = history.last;
    if (
      current !== null &&
      current.result === 'sent-back' &&
      running === current.to &&
      health !== 'healthy'
    ) {
      // The controller sent the site back: its old digest must be seen healthy, or a person looks.
      if (now > current.at + settings.waitMs + settings.maxHealthAgeMs) {
        return stop('sent-back-unhealthy', site.slug);
      }
      return { kind: 'wait', site: site.slug };
    }

    const live = history.last;
    states.push({
      slug: site.slug,
      digest: running,
      previousDigest:
        live !== null && live.result !== 'sent-back' && live.to === running ? live.from : null,
      movedAt: live === null ? 0 : live.at,
      runningReleasedAt: history.releasedAt.get(running) ?? 0,
      health: { state: health, at: now },
      held: false,
      refusedDigests: history.refused,
    });
  }

  const move = nextMove({ now, release, sites: states, settings });
  switch (move.kind) {
    case 'nothing':
      return idle;
    case 'wait':
      return { kind: 'wait', site: move.site };
    case 'stop':
      return stop(move.reason, move.site);
    case 'move': {
      const current = states.find((s) => s.slug === move.site);
      if (current === undefined) return stop('bad-move-record', move.site);
      // Written and synced before the deploy call, so a crash in between is seen by the next pass.
      await record({
        slug: move.site,
        from: current.digest,
        to: move.digest,
        releasedAt: release.releasedAt,
        result: 'started',
      });
      await deployQuietly(ports.host, move.site, move.digest);
      return { kind: 'moved', site: move.site, from: current.digest, digest: move.digest };
    }
    case 'back': {
      const current = states.find((s) => s.slug === move.site);
      if (current === undefined) return stop('bad-move-record', move.site);
      await record({
        slug: move.site,
        from: current.digest,
        to: move.digest,
        releasedAt: release.releasedAt,
        result: 'sent-back',
      });
      await deployQuietly(ports.host, move.site, move.digest);
      return { kind: 'sent-back', site: move.site, from: current.digest, digest: move.digest };
    }
  }
}

/** A host that does not answer is no error here: the record stands, and the next pass reads the host. */
async function deployQuietly(host: RolloutHost, slug: string, digest: string): Promise<void> {
  try {
    await host.deploy(slug, digest);
  } catch {
    // Read on the next pass.
  }
}
