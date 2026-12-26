import { stat } from 'node:fs/promises';
import type { ImageMove, StateRecord, StateStore } from './executePorts.js';
import { checkBackupBeforeMove, type BackupCheckPort } from './backupBeforeMove.js';
import {
  decide,
  type HealthState,
  type OpenMove,
  type TableRelease,
  type TableSite,
  type SkipReason,
  type TableStatus,
} from './nextMove.js';

/**
 * One pass of the rollout that moves each listed site to the newest accepted Ghost release. What a
 * site runs and how healthy it is are READ from its host on every pass; what the controller has
 * written (a move started, deployed, closed, or sent back) is read from the step file. The decision
 * is `decide` (the table); this module reads, writes the step records in order and performs the one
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

export interface RolloutSite {
  readonly slug: string;
  /** The tenant id the first deploy's step record is keyed by. */
  readonly tenantId: string;
  /** Being created or moved (`busy`), or erased: read from the controller's steps and the register. */
  readonly status: TableStatus;
  /** The digest the site runs before any rollout move (the register's). */
  readonly firstDigest?: string;
}

/**
 * The host's offline proof is switched off, so no move can be checked before its first write. The
 * pass stops with this word: a move that is due cannot be made, and the line must not say idle.
 */
export class OfflineProofOff extends Error {
  readonly reason = 'offline-proof-off';
  constructor() {
    super('the offline proof is switched off on the host');
    this.name = 'OfflineProofOff';
  }
}

/** The host's answers. `status` rejects when the host does not answer; `deploy` rejects when it does not take the image. */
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
  /** Why the release key file is missing, unreadable or empty, or undefined when it is usable. Checked at the pass's start. */
  readonly keysProblem: () => Promise<string | undefined>;
  /**
   * The backup gate every site move passes (workspace#6109). Absent, or with no port, every move is
   * refused: closed by default. A going-back is not gated.
   */
  readonly backup?: { readonly port: BackupCheckPort | undefined; readonly maxAgeMs: number };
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

export type RolloutState = 'idle' | 'moving' | 'waiting' | 'stopped';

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
    result !== 'deployed' &&
    result !== 'healthy' &&
    result !== 'going-back' &&
    result !== 'sent-back' &&
    result !== 'erased' &&
    result !== 'abandoned'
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
 * (or counts another deploy of it, and clears `deployedAt`); `deployed` is written once a deploy
 * returned well; `healthy` closes the move and names the digest's release; `going-back` opens a
 * go-back (`from` is the bad digest, `to` the one returned to); `sent-back` closes it and refuses the
 * bad digest. A record of unknown shape stops the fold: the rollout runs nothing.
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
    const open = history.open;
    switch (move.result) {
      case 'started':
        if (
          open !== null &&
          open.kind === 'move' &&
          open.from === move.from &&
          open.to === move.to
        ) {
          history.open = { ...open, starts: open.starts + 1, deployedAt: null };
        } else {
          history.open = {
            kind: 'move',
            from: move.from,
            to: move.to,
            releasedAt: move.releasedAt,
            at,
            deployedAt: null,
            starts: 1,
          };
        }
        break;
      case 'deployed':
        if (open !== null && sameStep(open, move)) history.open = { ...open, deployedAt: at };
        break;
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
          deployedAt: null,
          starts: 1,
        };
        break;
      case 'sent-back':
        history.refused.push(move.from);
        history.open = null;
        break;
      case 'erased':
        // A going-back that began is a verdict on its release, whatever becomes of the site.
        if (open !== null && open.kind === 'back') history.refused.push(open.to);
        history.open = null;
        break;
      case 'abandoned':
        history.open = null;
        break;
    }
  }
  return { ok: true, sites: out };
}

/**
 * The one derivation of which release is held back, from the history alone. Every caller uses it:
 * a release is held when a site's history says it went sick there, whatever the site is now.
 *  - a `sent-back` of it (`refused`), or a going-back from it still open, listed or not, erased or not;
 *  - a move to it still open on a site the list does not name (the list holds that site, it does not
 *    free the release: nothing reads its health).
 * A move to it still open on a listed site is not a verdict: that site's own rows decide it. A move
 * closed healthy, closed `abandoned`, or closed `erased` is not a verdict either.
 */
export function releasesHeldBack(
  sites: readonly { readonly listed: boolean; readonly history: SiteHistory }[]
): ReadonlySet<string> {
  const held = new Set<string>();
  for (const { listed, history } of sites) {
    for (const digest of history.refused) held.add(digest);
    const open = history.open;
    if (open === null) continue;
    if (open.kind === 'back' || !listed) held.add(open.to);
  }
  return held;
}

/**
 * The step a record names, in its own direction: a move goes from its `from` to its `to`; a go-back
 * goes from the bad digest (its `to`) back to its `from`.
 */
function stepFrom(open: OpenMove): string {
  return open.kind === 'move' ? open.from : open.to;
}
function stepTo(open: OpenMove): string {
  return open.kind === 'move' ? open.to : open.from;
}
function sameStep(open: OpenMove, move: ImageMove): boolean {
  return move.from === stepFrom(open) && move.to === stepTo(open);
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

/**
 * A site is busy while the controller's own step file holds an unfinished step for it: the latest
 * record of one of its steps (`<tenantId>/<step>`, plan.ts) is not `complete` or `not-applicable`.
 * Read on every pass, because an approval run writes its steps after the sites were resolved.
 */
export function busyFromSteps(records: readonly StateRecord[], tenantId: string): boolean {
  if (tenantId === '') return false;
  const latest = new Map<string, string>();
  for (const r of records) {
    if (r.key === undefined || !r.key.startsWith(`${tenantId}/`)) continue;
    latest.set(r.key, r.event);
  }
  return [...latest.values()].some((event) => event !== 'complete' && event !== 'not-applicable');
}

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
  const stopWith = (reason: string, site: string | null): RolloutResult => ({
    ...idle,
    state: 'stopped',
    reason,
    site,
  });
  if (!settings.enabled || sites.length === 0) return idle;

  const problem = await ports.writerProblem();
  if (problem !== undefined) return stopWith('state-file-shared', null);
  if ((await ports.keysProblem()) !== undefined) return stopWith('rollout-settings', null);

  let records: readonly StateRecord[];
  try {
    records = await ports.state.readAll();
  } catch {
    return stopWith('state-unreadable', null);
  }
  const unnamed = sites.find((site) => site.status === 'ready' && site.firstDigest === undefined);
  if (unnamed !== undefined) return stopWith('no-first-digest', unnamed.slug);
  const fold = foldHistory(records, sites);
  if (!fold.ok) return stopWith(fold.reason, fold.site);

  // No release is read as no offer, not as idle: the open moves below are still read and acted on.
  const release = await ports.newestRelease();

  // The history decides, not the list: a site the list does not name is held, never read, but its
  // move to this release, or its going-back from it, or a `sent-back` of it, still says the release
  // went sick there.
  const listed = new Set(sites.map((s) => s.slug));
  const unlisted = [
    ...new Set(
      records.flatMap((r) => {
        const named = (r.imageMove as { slug?: unknown } | undefined)?.slug;
        return typeof named === 'string' && !listed.has(named) ? [named] : [];
      })
    ),
  ].map((slug) => ({ slug, tenantId: '', status: 'ready' as const }));
  const whole = foldHistory(records, [...sites, ...unlisted]);
  if (!whole.ok) return stopWith(whole.reason, whole.site);
  const heldBack =
    release !== null &&
    releasesHeldBack(
      [...whole.sites].map(([slug, history]) => ({ listed: listed.has(slug), history }))
    ).has(release.digest);

  const tableSites: TableSite[] = [];
  for (const site of sites) {
    const history = fold.sites.get(site.slug);
    if (history === undefined) return stopWith('bad-move-record', site.slug);
    const status: TableStatus =
      site.status === 'ready' && busyFromSteps(records, site.tenantId) ? 'busy' : site.status;
    let answer: SiteAnswer = { health: 'unknown', running: null };
    if (status === 'ready') {
      try {
        answer = parseSiteStatus(await ports.host.status(site.slug));
      } catch {
        answer = { health: 'unknown', running: null };
      }
    }
    tableSites.push({
      slug: site.slug,
      status,
      running: answer.running,
      health: answer.health,
      runningReleasedAt:
        answer.running === null ? null : (history.releasedAt.get(answer.running) ?? null),
      open: history.open,
      refused: history.refused,
    });
  }

  const decision = decide({ now, release, sites: tableSites, settings, heldBack });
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

  // The offline proof is fetched and checked before the first write of a move or a go-back. A move
  // needs the proof of both digests: the one it goes to, and the one it comes from, so that a sick
  // site can always be put back. A go-back needs only the one it goes back to.
  let action = decision.action;
  let goBackFailed: string | null = null;
  // The backup gate: a move is written only when the site has a recent finished backup. A refused
  // move is skipped (and tried again on a later pass); nothing is written and nothing is deployed.
  if (action.kind === 'move') {
    const gate = await checkBackupBeforeMove({
      siteId: action.site,
      now: new Date(ports.now()),
      maxAgeMs: ports.backup?.maxAgeMs ?? 0,
      port: ports.backup?.port,
    });
    if (!gate.allowed) {
      skipped.push({ slug: action.site, reason: 'no-backup' });
      action = { kind: 'nothing' };
    }
  }
  // The verdict comes first: a going-back that is due is written before its proof is checked, so the
  // release that went wrong here is held even when the going-back cannot be done. The proof check
  // below stops the deploy, not the verdict.
  if (action.kind === 'back' && action.record) {
    const open = byslug(action.site).open as OpenMove;
    await record({
      slug: action.site,
      from: open.to,
      to: open.from,
      releasedAt: open.releasedAt,
      result: 'going-back',
    });
  }
  if (action.kind === 'move' || action.kind === 'back') {
    const site = action.site;
    const checks: { digest: string; onFail: SkipReason | 'go-back-unavailable' }[] =
      action.kind === 'move'
        ? [
            { digest: action.digest, onFail: 'proof-unavailable' },
            { digest: action.from, onFail: 'from-unproven' },
          ]
        : [{ digest: action.digest, onFail: 'go-back-unavailable' }];
    for (const check of checks) {
      try {
        await ports.host.prepare(site, check.digest);
      } catch (e) {
        if (e instanceof OfflineProofOff) return stopWith(e.reason, site);
        if (check.onFail === 'go-back-unavailable') {
          // A going-back that cannot be done is a stop, on every pass until it can: never idle.
          goBackFailed = site;
        } else {
          skipped.push({ slug: site, reason: check.onFail });
        }
        action = { kind: 'nothing' };
        break;
      }
    }
  }

  for (const close of decision.closes) {
    const open = byslug(close.slug).open as OpenMove;
    // A sent-back move is written in its going-back direction; healthy and erased in the move's own.
    const back = close.result === 'sent-back';
    await record({
      slug: close.slug,
      from: back ? open.to : stepFrom(open),
      to: back ? open.from : stepTo(open),
      releasedAt: open.releasedAt,
      result: close.result,
    });
  }

  if (decision.stamp !== null) {
    // The deploy ended before the controller stopped: its end is written now, and the limit counts from here.
    const open = byslug(decision.stamp).open as OpenMove;
    await record({
      slug: decision.stamp,
      from: stepFrom(open),
      to: stepTo(open),
      releasedAt: open.releasedAt,
      result: 'deployed',
    });
  }

  let moved = 0;
  let deployed = false;
  let movedReleasedAt: number | null = null;
  if (action.kind === 'move') {
    // A deploy again of an open move (its own from) names the release the move was opened with; a
    // new move names the newest release, which the table offers only when one is readable.
    const openMove = byslug(action.site).open;
    const releasedAt = openMove !== null ? openMove.releasedAt : release?.releasedAt;
    if (releasedAt === undefined) return stopWith('pass-error', action.site);
    movedReleasedAt = releasedAt;
    // Written and synced before the deploy call, so a crash in between is seen by the next pass.
    await record({
      slug: action.site,
      from: action.from,
      to: action.digest,
      releasedAt,
      result: 'started',
    });
    deployed = await deployQuietly(ports.host, action.site, action.digest);
    moved = 1;
  } else if (action.kind === 'back') {
    // The going-back was written above, before its proof was checked.
    deployed = await deployQuietly(ports.host, action.site, action.digest);
  }
  if (deployed && action.kind !== 'nothing' && action.kind !== 'wait') {
    // Written once the deploy returned well; a crash before this line is seen on the next pass.
    const open = byslug(action.site).open;
    await record({
      slug: action.site,
      from: action.kind === 'move' ? action.from : (open as OpenMove).to,
      to: action.digest,
      releasedAt: movedReleasedAt ?? (open as OpenMove).releasedAt,
      result: 'deployed',
    });
  }

  const closedSlugs = new Set(decision.closes.map((c) => c.slug));
  const openLeft = tableSites.some((s) => s.open !== null && !closedSlugs.has(s.slug));
  const stopped =
    goBackFailed !== null ? { reason: 'go-back-unavailable', site: goBackFailed } : decision.stop;
  const state: RolloutState =
    stopped !== null
      ? 'stopped'
      : decision.waiting
        ? 'waiting'
        : moved > 0 || action.kind === 'back' || action.kind === 'wait' || openLeft
          ? 'moving'
          : 'idle';
  return {
    state,
    reason: stopped?.reason ?? (decision.waiting ? 'no-way-back' : null),
    site: stopped?.site ?? (action.kind === 'nothing' ? null : action.site),
    moved,
    skipped,
    release: release?.digest ?? null,
  };
}

/** True when the host took the call: a host that does not answer or refuses is read on the next pass. */
async function deployQuietly(host: RolloutHost, slug: string, digest: string): Promise<boolean> {
  try {
    await host.deploy(slug, digest);
    return true;
  } catch {
    return false;
  }
}
