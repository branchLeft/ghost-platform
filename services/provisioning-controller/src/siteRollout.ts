import { stat } from 'node:fs/promises';
import type { ImageMove, StateRecord, StateStore } from './executePorts.js';
import {
  decide,
  type HealthState,
  type OpenMove,
  type TableRelease,
  type TableSite,
  type TableStatus,
} from './nextMove.js';

/**
 * One pass of the rollout that moves each listed site to the newest accepted Ghost release. What a
 * site runs and how healthy it is are READ from its host on every pass; what the controller has
 * written (a move started, closed, or sent back) is read from the step file. The decision is
 * `decide` (the table); this module reads, writes the step records in order and performs the one
 * action the table gives. Each record is written before the step it announces.
 */

const DIGEST = /^sha256:[0-9a-f]{64}$/;
/** The approval id the rollout's records carry: the rollout has no approval of its own. */
export const ROLLOUT_APPROVAL = 'site-rollout';

/** Trouble with the rollout's own state or settings: stops the rollout, never the controller. */
export const ROLLOUT_STOPS = [
  'state-file-shared',
  'state-unreadable',
  'bad-move-record',
  'no-first-digest',
  'pass-error',
] as const;
export type RolloutStopWord = (typeof ROLLOUT_STOPS)[number];

export interface RolloutSite {
  readonly slug: string;
  /** The tenant id the first deploy's step record is keyed by. */
  readonly tenantId: string;
  /** The site's status in the register: a hold, a change in progress, or erased. */
  readonly status: TableStatus;
  /** The digest the site runs before any rollout move (the register's). */
  readonly firstDigest?: string;
}

/** The host's answers. `status` rejects when the host does not answer; `deploy` resolves on any exit code. */
export interface RolloutHost {
  status(slug: string): Promise<string>;
  /** Fetches and checks the offline proof of `digest` for the site, before any step is written. */
  prepare(slug: string, digest: string): Promise<void>;
  deploy(slug: string, digest: string): Promise<void>;
}

export interface RolloutPorts {
  readonly host: RolloutHost;
  readonly state: StateStore;
  /** An ISO 8601 instant. */
  readonly now: () => string;
  /** The newest accepted release, or null. */
  readonly newestRelease: () => Promise<TableRelease | null>;
  /** Why this controller may not be the state file's only writer, or undefined when it may. */
  readonly writerProblem: () => Promise<string | undefined>;
}

export interface RolloutSettings {
  readonly enabled: boolean;
  readonly goBackAfterMs: number;
}

export interface RolloutInput {
  readonly now: number;
  readonly sites: readonly RolloutSite[];
  readonly settings: RolloutSettings;
}

export type RolloutState = 'idle' | 'moving' | 'stopped';

/** One pass's outcome: the state, the reason when stopped, and the counts the host line prints. */
export interface RolloutResult {
  readonly state: RolloutState;
  readonly reason: string | null;
  readonly site: string | null;
  /** 1 when a move was started this pass, 0 otherwise. */
  readonly moved: number;
  readonly skipped: readonly { readonly slug: string; readonly reason: string }[];
  /** The newest release's digest, or null when there is none. */
  readonly release: string | null;
}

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
  const result = v['result'];
  if (
    result !== 'started' &&
    result !== 'healthy' &&
    result !== 'going-back' &&
    result !== 'sent-back'
  ) {
    return undefined;
  }
  return v as unknown as ImageMove;
}

export interface SiteHistory {
  /** The move not yet closed, or null. */
  open: OpenMove | null;
  /** Digests refused for this site: each a `sent-back` record's `from`. */
  readonly refused: string[];
  /** The release time of each digest the site has run (its first digest: its first deploy). */
  readonly releasedAt: Map<string, number>;
}

export type Fold =
  | { readonly ok: true; readonly sites: Map<string, SiteHistory> }
  | { readonly ok: false; readonly reason: 'bad-move-record'; readonly site: string | null };

/**
 * Folds the step records of the listed sites into each one's open move. `started` opens a move
 * (or counts another deploy of it); `healthy` closes it and names the digest's release; `going-back`
 * opens a go-back (`from` is the bad digest, `to` the one returned to); `sent-back` closes it and
 * refuses the bad digest. A record of unknown shape stops the fold: the rollout runs nothing.
 */
export function foldHistory(records: readonly StateRecord[], sites: readonly RolloutSite[]): Fold {
  const out = new Map<string, SiteHistory>();
  for (const site of sites) {
    const firstDeploy = records.find(
      (r) => r.key === `${site.tenantId}/first-deploy` && r.event === 'complete'
    );
    const at = firstDeploy === undefined ? NaN : Date.parse(firstDeploy.at);
    out.set(site.slug, {
      open: null,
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
    switch (move.result) {
      case 'started': {
        const open = history.open;
        if (
          open !== null &&
          open.kind === 'move' &&
          open.from === move.from &&
          open.to === move.to
        ) {
          history.open = { ...open, starts: open.starts + 1 };
        } else {
          history.open = {
            kind: 'move',
            from: move.from,
            to: move.to,
            releasedAt: move.releasedAt,
            at,
            starts: 1,
          };
        }
        break;
      }
      case 'healthy':
        history.releasedAt.set(move.to, move.releasedAt);
        history.open = null;
        break;
      case 'going-back':
        history.open = {
          kind: 'back',
          from: move.to,
          to: move.from,
          releasedAt: move.releasedAt,
          at,
          starts: 1,
        };
        break;
      case 'sent-back':
        history.refused.push(move.from);
        history.open = null;
        break;
    }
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

const SITE_STOP = (reason: string, site: string | null): RolloutResult => ({
  state: 'stopped',
  reason,
  site,
  moved: 0,
  skipped: [],
  release: null,
});

/** One rollout pass: the table's decision, written in order, then at most one deploy. */
export async function runRolloutPass(
  input: RolloutInput,
  ports: RolloutPorts
): Promise<RolloutResult> {
  const { now, sites, settings } = input;
  const idle: RolloutResult = {
    state: 'idle',
    reason: null,
    site: null,
    moved: 0,
    skipped: [],
    release: null,
  };
  if (!settings.enabled || sites.length === 0) return idle;

  const problem = await ports.writerProblem();
  if (problem !== undefined) return SITE_STOP('state-file-shared', null);

  let records: readonly StateRecord[];
  try {
    records = await ports.state.readAll();
  } catch {
    return SITE_STOP('state-unreadable', null);
  }
  const unnamed = sites.find((site) => site.status === 'ready' && site.firstDigest === undefined);
  if (unnamed !== undefined) return SITE_STOP('no-first-digest', unnamed.slug);
  const fold = foldHistory(records, sites);
  if (!fold.ok) return SITE_STOP(fold.reason, fold.site);

  const release = await ports.newestRelease();
  if (release === null) return idle;
  const releaseDigest = release.digest;

  const tableSites: TableSite[] = [];
  for (const site of sites) {
    const history = fold.sites.get(site.slug);
    if (history === undefined) return SITE_STOP('bad-move-record', site.slug);
    let answer: SiteAnswer = { health: 'unknown', running: null };
    if (site.status === 'ready') {
      try {
        answer = parseSiteStatus(await ports.host.status(site.slug));
      } catch {
        answer = { health: 'unknown', running: null };
      }
    }
    tableSites.push({
      slug: site.slug,
      status: site.status,
      running: answer.running,
      health: answer.health,
      runningReleasedAt:
        answer.running === null ? 0 : (history.releasedAt.get(answer.running) ?? 0),
      open: history.open,
      refused: history.refused,
    });
  }

  const decision = decide({ now, release, sites: tableSites, settings });
  const skipped = decision.skipped.map((s) => ({ slug: s.slug, reason: s.reason }));
  const byslug = (slug: string): TableSite => tableSites.find((s) => s.slug === slug) as TableSite;
  const record = async (move: ImageMove): Promise<void> => {
    await ports.state.append({
      at: ports.now(),
      approvalId: ROLLOUT_APPROVAL,
      event: 'image-move',
      imageMove: move,
    });
  };

  // The offline proof is fetched and checked before the first write of a move or a go-back.
  let moved = 0;
  let action = decision.action;
  if (action.kind === 'move' || action.kind === 'back') {
    try {
      await ports.host.prepare(action.site, action.digest);
    } catch {
      skipped.push({ slug: action.site, reason: 'proof-unavailable' });
      action = { kind: 'nothing' };
    }
  }

  for (const close of decision.closes) {
    const open = byslug(close.slug).open as OpenMove;
    if (close.result === 'healthy') {
      await record({
        slug: close.slug,
        from: open.from,
        to: open.to,
        releasedAt: open.releasedAt,
        result: 'healthy',
      });
    } else {
      await record({
        slug: close.slug,
        from: open.to,
        to: open.from,
        releasedAt: open.releasedAt,
        result: 'sent-back',
      });
    }
  }

  let stateNow = false;
  if (action.kind === 'move') {
    // Written and synced before the deploy call, so a crash in between is seen by the next pass.
    await record({
      slug: action.site,
      from: action.from,
      to: action.digest,
      releasedAt: release.releasedAt,
      result: 'started',
    });
    await deployQuietly(ports.host, action.site, action.digest);
    moved = 1;
    stateNow = true;
  } else if (action.kind === 'back') {
    const open = byslug(action.site).open as OpenMove;
    if (action.record) {
      await record({
        slug: action.site,
        from: open.to,
        to: open.from,
        releasedAt: open.releasedAt,
        result: 'going-back',
      });
    }
    await deployQuietly(ports.host, action.site, action.digest);
    stateNow = true;
  }

  const closedSlugs = new Set(decision.closes.map((c) => c.slug));
  const openLeft = tableSites.some((s) => s.open !== null && !closedSlugs.has(s.slug));
  const stopped = decision.stop;
  const state: RolloutState =
    stopped !== null
      ? 'stopped'
      : stateNow || openLeft || action.kind === 'wait'
        ? 'moving'
        : 'idle';
  return {
    state,
    reason: stopped?.reason ?? null,
    site: stopped?.site ?? (action.kind === 'nothing' ? null : action.site),
    moved,
    skipped,
    release: releaseDigest,
  };
}

/** A host that does not answer is no error here: the record stands, and the next pass reads the host. */
async function deployQuietly(host: RolloutHost, slug: string, digest: string): Promise<void> {
  try {
    await host.deploy(slug, digest);
  } catch {
    // Read on the next pass.
  }
}
