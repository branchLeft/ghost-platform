import type { BumpState, BumpStateMachine } from './bumpStateMachine.js';
import { resolveCallDeadlines, withDeadline, type CallDeadlines } from './deadlines.js';
import { assertGatesGreen } from './gates.js';
import { assertModelFreeEnvironment, type ModelFreeEnvironment } from './modelFreeEnvironment.js';
import type { ReleaseProgress, ReleaseProgressStore, ProgressMember } from './releaseProgress.js';
import { PROGRESS_FORMAT } from './releaseProgress.js';
import {
  bounded,
  bumpOne,
  messageOf,
  probeMember,
  type BoundedDependencies,
  type Held,
  type HoldReason,
  type MemberProblem,
  type Release,
  type RingControllerDependencies,
  type RingMember,
} from './ringController.js';
import {
  MYSQL_CANARY_RING,
  MYSQL_GATED_RING,
  RING_ORDER,
  validateBakeConfig,
  type RingBakeConfig,
} from './rings.js';

/**
 * One tick of a release: exactly one bounded step, saved, then return. The
 * next tick resumes from the saved progress. See README.md in this directory
 * for the step table, the write-ahead values and what a crash in each step
 * leaves behind.
 */

export interface TickDependencies extends RingControllerDependencies {
  /**
   * The machine for a member whose bump an earlier tick (or process) started,
   * rebuilt from that tenant's own saved record, in whatever state the record
   * says. Never starts a bump. A tenant with no record is returned `pending`.
   */
  reopenBump(member: RingMember, release: Release): Promise<BumpStateMachine>;
}

export type TickOutcome =
  | { status: 'completed' }
  | Held
  /** A step ran and saved; the next tick takes the next one. */
  | { status: 'advanced'; step: string }
  /** The bake window is still open; nothing changed. */
  | { status: 'waiting'; until: number };

/** Another release is part-way through: this one is refused, and the saved one is left alone. */
export class ReleaseInFlightError extends Error {
  constructor(readonly savedDigest: string) {
    super('another release is part-way through the rings; it is not abandoned for a new one');
    this.name = 'ReleaseInFlightError';
  }
}

/**
 * The most members one ring may have for a tick to stay inside the unit's
 * timeout. A larger ring holds as `probe-failed` before anything is bumped;
 * raising the cap means raising `TICK_UNIT_TIMEOUT_SECONDS` with it.
 */
export const MAX_RING_MEMBERS = 6;

/**
 * `TimeoutStartSec` of the ring controller's unit, in seconds. The unit file
 * lives in the infrastructure repo and a test there pins the same number; the
 * test here holds this above the longest step.
 */
export const TICK_UNIT_TIMEOUT_SECONDS = 5400;

/**
 * The longest one tick can run: the slowest step, every outside call at its
 * own deadline. The bake pass is the widest, since each of `MAX_RING_MEMBERS`
 * may be probed and then reverted; the bump is the longest single call.
 */
export function longestTickStepMs(given: Partial<CallDeadlines> = {}): number {
  const d = resolveCallDeadlines(given);
  const steps = [
    d.runGatesMs + d.holdMs,
    d.listMembersMs + d.holdMs,
    d.bumpMs + d.abortMs + d.holdMs,
    MAX_RING_MEMBERS * (d.healthMs + d.reportedErrorsMs + d.revertMs) + d.holdMs,
    d.recordPromotionMs + d.closeBakeWindowMs + d.holdMs,
  ];
  return Math.max(...steps);
}

/** The slack the unit's timeout keeps over `longestTickStepMs`, for the saves and the process start. */
export const TICK_TIMEOUT_MARGIN = 1.25;

function bump(progress: ReleaseProgress, change: Partial<ReleaseProgress>): ReleaseProgress {
  return { ...progress, ...change, seq: progress.seq + 1 };
}

function withMember(
  progress: ReleaseProgress,
  index: number,
  change: Partial<ProgressMember>,
  more: Partial<ReleaseProgress> = {}
): ReleaseProgress {
  const members = progress.members.map((m, i) => (i === index ? { ...m, ...change } : m));
  return bump(progress, { ...more, members });
}

function heldFor(
  progress: ReleaseProgress,
  at: Held['at'],
  reason: HoldReason,
  extra: { tenantId?: string; detail?: string } = {}
): Held {
  return {
    status: 'held',
    at,
    reason,
    digest: progress.digest,
    version: progress.version,
    ...(extra.tenantId === undefined ? {} : { tenantId: extra.tenantId }),
    ...(extra.detail === undefined ? {} : { detail: extra.detail }),
  };
}

interface Tick {
  release: Release;
  deps: BoundedDependencies & TickDependencies;
  config: RingBakeConfig;
  store: ReleaseProgressStore;
}

/**
 * Saves the hold before raising it, then marks it raised, so a stop between
 * the two raises it again (at least once) and a stop before the first loses
 * nothing: the saved hold is what the next tick raises.
 */
async function holdRelease(tick: Tick, progress: ReleaseProgress, held: Held): Promise<Held> {
  const saved = bump(progress, { phase: 'held', held, holdRaised: false });
  await tick.store.save(saved);
  return raiseSavedHold(tick, saved);
}

async function raiseSavedHold(tick: Tick, saved: ReleaseProgress): Promise<Held> {
  const held = saved.held as Held;
  await tick.deps.hold(held);
  await tick.store.save(bump(saved, { holdRaised: true }));
  return held;
}

const advanced = (step: string): TickOutcome => ({ status: 'advanced', step });

/**
 * Takes one step of `release`. `store` holds the progress between ticks; a
 * saved file that cannot be trusted throws, and nothing runs. The model-free
 * environment check and the bake config check run on every tick, as in
 * `runRelease`.
 */
export async function runReleaseTick(
  release: Release,
  given: TickDependencies,
  config: RingBakeConfig,
  env: ModelFreeEnvironment,
  store: ReleaseProgressStore
): Promise<TickOutcome> {
  assertModelFreeEnvironment(env);
  validateBakeConfig(config);
  const deps = { ...bounded(given), reopenBump: given.reopenBump.bind(given) };
  const tick: Tick = { release, deps, config, store };

  const saved = await store.load();
  if (saved !== undefined && saved.digest !== release.digest) {
    if (saved.phase !== 'completed' && saved.phase !== 'held') {
      throw new ReleaseInFlightError(saved.digest);
    }
  }
  if (saved === undefined || saved.digest !== release.digest) {
    return start(tick, saved);
  }

  switch (saved.phase) {
    case 'completed':
      return { status: 'completed' };
    case 'held':
      if (saved.holdRaised !== true) return raiseSavedHold(tick, saved);
      return saved.held as Held;
    case 'gates':
      return gatesStep(tick, saved);
    case 'ring-enter':
      return enterStep(tick, saved);
    case 'ring-bump':
      return bumpStep(tick, saved);
    case 'ring-bake':
      return bakeStep(tick, saved);
    case 'ring-promote':
      return promoteStep(tick, saved);
  }
}

async function start(tick: Tick, previous: ReleaseProgress | undefined): Promise<TickOutcome> {
  const { release } = tick;
  const fresh: ReleaseProgress = {
    format: PROGRESS_FORMAT,
    seq: (previous?.seq ?? 0) + 1,
    digest: release.digest,
    version: release.version,
    phase: 'gates',
    ringIndex: 0,
    mysqlCanaryReady: false,
    members: [],
  };
  if (release.route !== 'fast-path') {
    return holdRelease(tick, fresh, heldFor(fresh, 'preflight', 'consent-required'));
  }
  await tick.store.save(fresh);
  return advanced('started');
}

async function gatesStep(tick: Tick, progress: ReleaseProgress): Promise<TickOutcome> {
  let report;
  try {
    report = await tick.deps.runGates(tick.release.digest);
  } catch (err) {
    return holdRelease(
      tick,
      progress,
      heldFor(progress, 'gates', 'gate-red', { detail: `the gates did not run: ${messageOf(err)}` })
    );
  }
  const verdict = assertGatesGreen(report, tick.release);
  if (!verdict.ok) {
    return holdRelease(
      tick,
      progress,
      heldFor(progress, 'gates', verdict.reason, { detail: verdict.detail })
    );
  }
  await tick.store.save(bump(progress, { phase: 'ring-enter', ringIndex: 0 }));
  return advanced('gates-green');
}

async function enterStep(tick: Tick, progress: ReleaseProgress): Promise<TickOutcome> {
  const ring = RING_ORDER[progress.ringIndex] as (typeof RING_ORDER)[number];
  if (ring === MYSQL_GATED_RING && !progress.mysqlCanaryReady) {
    return holdRelease(
      tick,
      progress,
      heldFor(progress, ring, 'no-mysql-in-ring-0', {
        detail: 'no MySQL canary in ring 0 is done and healthy',
      })
    );
  }
  let listed: readonly RingMember[];
  try {
    listed = await tick.deps.listMembers(ring);
  } catch (err) {
    return holdRelease(
      tick,
      progress,
      heldFor(progress, ring, 'probe-failed', {
        detail: `listing members failed: ${messageOf(err)}`,
      })
    );
  }
  if (listed.length > MAX_RING_MEMBERS) {
    return holdRelease(
      tick,
      progress,
      heldFor(progress, ring, 'probe-failed', {
        detail: `the ring has ${listed.length} members; one tick is bounded for at most ${MAX_RING_MEMBERS}`,
      })
    );
  }
  const now = tick.deps.clock.now();
  const members: ProgressMember[] = listed.map((m) => ({
    tenantId: m.tenantId,
    engine: m.engine,
    bump: 'pending',
    promotion: 'pending',
  }));
  // An empty ring opens its window on entry.
  const empty = members.length === 0;
  await tick.store.save(
    bump(progress, {
      phase: empty ? 'ring-bake' : 'ring-bump',
      ringStartedAt: now,
      members,
      ...(empty ? { bakeEndsAt: now + tick.config[ring].bakeMs } : {}),
    })
  );
  return advanced(`entered-${ring}`);
}

function memberOf(progress: ReleaseProgress, index: number): RingMember {
  const m = progress.members[index] as ProgressMember;
  return { tenantId: m.tenantId, engine: m.engine };
}

/** Where the last member's bump ending opens the bake window. */
function afterBump(tick: Tick, progress: ReleaseProgress, index: number): ReleaseProgress {
  const ring = RING_ORDER[progress.ringIndex] as (typeof RING_ORDER)[number];
  const done = withMember(progress, index, { bump: 'done' });
  if (done.members.some((m) => m.bump !== 'done')) return done;
  const now = tick.deps.clock.now();
  return bump(done, { phase: 'ring-bake', bakeEndsAt: now + tick.config[ring].bakeMs });
}

async function bumpStep(tick: Tick, progress: ReleaseProgress): Promise<TickOutcome> {
  const ring = RING_ORDER[progress.ringIndex] as (typeof RING_ORDER)[number];
  const stopped = progress.members.findIndex((m) => m.bump === 'bumping');
  if (stopped >= 0) {
    return settleStoppedBump(tick, progress, stopped);
  }
  const index = progress.members.findIndex((m) => m.bump === 'pending');
  if (index < 0) {
    // Nothing left to bump: only a hand-edited file gets here, and it is not trusted to say more.
    return holdRelease(
      tick,
      progress,
      heldFor(progress, ring, 'bump-not-done', { detail: 'no member is left to bump' })
    );
  }
  const member = memberOf(progress, index);
  // Written before the bump starts: a stop inside it is never read as "not started".
  const writing = withMember(progress, index, { bump: 'bumping' });
  await tick.store.save(writing);
  const outcome = await bumpOne(member, tick.release, tick.deps);
  if (outcome.state !== 'done') {
    return holdRelease(
      tick,
      writing,
      heldFor(writing, ring, 'bump-not-done', {
        tenantId: member.tenantId,
        detail: outcome.detail ?? `bump ended in '${outcome.state}'`,
      })
    );
  }
  await tick.store.save(afterBump(tick, writing, index));
  return advanced(`bumped-${member.tenantId}`);
}

/**
 * An earlier tick stopped with this member `bumping`. Its own saved record
 * says how far the bump got: `done` means the stop came after the bump and
 * before this file was saved, so the release carries on. Anything else is a
 * bump nobody can finish from here, and is never started again.
 */
async function settleStoppedBump(
  tick: Tick,
  progress: ReleaseProgress,
  index: number
): Promise<TickOutcome> {
  const ring = RING_ORDER[progress.ringIndex] as (typeof RING_ORDER)[number];
  const member = memberOf(progress, index);
  let state: BumpState;
  try {
    state = (await tick.deps.reopenBump(member, tick.release)).getState();
  } catch (err) {
    return holdRelease(
      tick,
      progress,
      heldFor(progress, ring, 'bump-not-done', {
        tenantId: member.tenantId,
        detail: `the stopped bump could not be read back: ${messageOf(err)}`,
      })
    );
  }
  if (state === 'done') {
    await tick.store.save(afterBump(tick, progress, index));
    return advanced(`bumped-${member.tenantId}`);
  }
  return holdRelease(
    tick,
    progress,
    heldFor(progress, ring, 'bump-not-done', {
      tenantId: member.tenantId,
      detail: `an earlier tick stopped inside this tenant's bump, which its own record has at '${state}'; the bump is not started again`,
    })
  );
}

async function bakeStep(tick: Tick, progress: ReleaseProgress): Promise<TickOutcome> {
  const ring = RING_ORDER[progress.ringIndex] as (typeof RING_ORDER)[number];
  const ringStartedAt = progress.ringStartedAt as number;
  const problems: MemberProblem[] = [];
  for (const m of progress.members) {
    const found = await probeMember(m.tenantId, tick.release, tick.deps, ringStartedAt);
    if (found !== undefined) problems.push(found);
  }
  if (problems.length > 0) {
    return regress(tick, progress, problems);
  }
  const now = tick.deps.clock.now();
  const endsAt = progress.bakeEndsAt as number;
  if (now < endsAt) {
    return { status: 'waiting', until: endsAt };
  }
  await tick.store.save(bump(progress, { phase: 'ring-promote' }));
  return advanced(`baked-${ring}`);
}

/** The state-machine call that puts a reopened member back on the old colour, whatever the stop left it in. */
async function revertReopened(machine: BumpStateMachine): Promise<BumpState> {
  switch (machine.getState()) {
    case 'done':
      return machine.abortAfterDone();
    case 'verifying':
    case 'reverting':
      return machine.recoverFromRevertInFlight();
    case 'reverted':
      return machine.recoverFromReverted();
    default:
      return machine.getState();
  }
}

async function regress(
  tick: Tick,
  progress: ReleaseProgress,
  problems: readonly MemberProblem[]
): Promise<TickOutcome> {
  const ring = RING_ORDER[progress.ringIndex] as (typeof RING_ORDER)[number];
  const notes: string[] = [];
  for (const problem of problems) {
    notes.push(`${problem.tenantId}: ${problem.detail}`);
    // A probe that failed is a block, not evidence: it reverts nothing.
    if (problem.reason === 'probe-failed') continue;
    try {
      const member = progress.members.find((m) => m.tenantId === problem.tenantId);
      const machine = await tick.deps.reopenBump(
        { tenantId: problem.tenantId, engine: (member as ProgressMember).engine },
        tick.release
      );
      const state = await withDeadline(
        revertReopened(machine),
        tick.deps.deadlines.revertMs,
        'the revert'
      );
      notes.push(`${problem.tenantId}: reverted, now '${state}'`);
    } catch (err) {
      notes.push(`${problem.tenantId}: revert failed: ${messageOf(err)}`);
    }
  }
  const first = problems[0] as MemberProblem;
  return holdRelease(
    tick,
    progress,
    heldFor(progress, ring, first.reason, { tenantId: first.tenantId, detail: notes.join('; ') })
  );
}

async function promoteStep(tick: Tick, progress: ReleaseProgress): Promise<TickOutcome> {
  const ring = RING_ORDER[progress.ringIndex] as (typeof RING_ORDER)[number];
  const index = progress.members.findIndex((m) => m.promotion !== 'closed');
  if (index < 0) return finishRing(tick, progress);

  const m = progress.members[index] as ProgressMember;
  const member = memberOf(progress, index);
  let current = progress;
  if (m.promotion === 'recording') {
    // Stopped between asking for the record and knowing it was written. Appending again could
    // write it twice, and nothing here can read the log, so this holds rather than guess.
    return holdRelease(
      tick,
      progress,
      heldFor(progress, ring, 'promotion-record-failed', {
        tenantId: member.tenantId,
        detail:
          'an earlier tick stopped while this promotion was being recorded; it is not recorded again',
      })
    );
  }
  if (m.promotion === 'pending') {
    // The last reversible moment comes after the record, so the record is written first.
    current = withMember(progress, index, { promotion: 'recording' });
    await tick.store.save(current);
    try {
      await tick.deps.recordPromotion({
        promotion: tick.release.digest,
        slot: member.tenantId,
        digest: tick.release.digest,
      });
    } catch (err) {
      return holdRelease(
        tick,
        current,
        heldFor(current, ring, 'promotion-record-failed', {
          tenantId: member.tenantId,
          detail: `the promotion record was not written: ${messageOf(err)}`,
        })
      );
    }
    current = withMember(current, index, { promotion: 'recorded' });
    await tick.store.save(current);
  }

  let state: BumpState;
  try {
    state = await withDeadline(
      closeReopened(await tick.deps.reopenBump(member, tick.release)),
      tick.deps.deadlines.closeBakeWindowMs,
      'closeBakeWindow()'
    );
  } catch (err) {
    return holdRelease(
      tick,
      current,
      heldFor(current, ring, 'bump-not-done', {
        tenantId: member.tenantId,
        detail: `closing the bake window failed: ${messageOf(err)}`,
      })
    );
  }
  if (state !== 'closed') {
    return holdRelease(
      tick,
      current,
      heldFor(current, ring, 'bump-not-done', {
        tenantId: member.tenantId,
        detail: `closing the bake window ended in '${state}'`,
      })
    );
  }
  const closed = withMember(current, index, { promotion: 'closed' });
  const last = closed.members.every((x) => x.promotion === 'closed');
  await tick.store.save(last ? ringDone(closed) : closed);
  return advanced(`promoted-${member.tenantId}`);
}

/** Closes the bake window of a reopened member, picking up a close an earlier tick began. */
async function closeReopened(machine: BumpStateMachine): Promise<BumpState> {
  switch (machine.getState()) {
    case 'closing':
      return machine.recoverFromClosing();
    case 'closed':
      return 'closed';
    default:
      return machine.closeBakeWindow();
  }
}

/** The ring is promoted: the next ring, or the end. */
function ringDone(progress: ReleaseProgress): ReleaseProgress {
  const ring = RING_ORDER[progress.ringIndex] as (typeof RING_ORDER)[number];
  const mysqlCanaryReady =
    progress.mysqlCanaryReady ||
    (ring === MYSQL_CANARY_RING && progress.members.some((m) => m.engine === 'mysql'));
  if (progress.ringIndex + 1 >= RING_ORDER.length) {
    return bump(progress, { phase: 'completed', mysqlCanaryReady });
  }
  return bump(progress, {
    phase: 'ring-enter',
    ringIndex: progress.ringIndex + 1,
    mysqlCanaryReady,
  });
}

async function finishRing(tick: Tick, progress: ReleaseProgress): Promise<TickOutcome> {
  const next = ringDone(progress);
  await tick.store.save(next);
  return next.phase === 'completed' ? { status: 'completed' } : advanced('ring-done');
}
