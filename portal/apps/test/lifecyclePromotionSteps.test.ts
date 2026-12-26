import { describe, expect, it } from 'vitest';
import { MAIL_HOLD_MS } from '../src/lifecycle/promotionMail.js';
import {
  PromotionSourceUnansweredError,
  runPromotionSteps,
  type ControllerPromotion,
  type PromotionStepDeps,
} from '../src/lifecycle/promotionSteps.js';

const DEMO = 'd1';
const OTHER = 'd2';
const SLOT = 2;
const LABEL = 'abc';

interface World {
  demoState: string;
  /** The state of the other demo that may be bound to the slot. */
  otherState: string;
  promotionState: string;
  boundTo: string[];
  label: string | null;
  published: boolean | 'unknown';
  retired: Set<string>;
  queued: number;
  slotReply: 'free' | 'locked' | 'refused' | 'unanswered';
  writes: string[];
  /** The Nth write lands, then the process "dies": the call throws. 0 = never. */
  dieAfterWrite: number;
  controllerDown: boolean;
  /** The queue never empties: every poll keeps items and answers not empty. */
  stuck: boolean;
  now: number;
  holds: Map<string, number>;
}

function freshWorld(overrides: Partial<World> = {}): World {
  return {
    demoState: 'PROMOTING',
    otherState: 'LIVE',
    promotionState: 'PROMOTED',
    boundTo: [DEMO],
    label: LABEL,
    published: false,
    retired: new Set(),
    queued: 2,
    slotReply: 'free',
    writes: [],
    dieAfterWrite: 0,
    controllerDown: false,
    stuck: false,
    now: 1_000_000,
    holds: new Map(),
    ...overrides,
  };
}

/** Records a write, then dies if this is the write the test chose to die after. */
function write(world: World, name: string): void {
  world.writes.push(name);
  if (world.dieAfterWrite !== 0 && world.writes.length === world.dieAfterWrite) {
    throw new Error('process died');
  }
}

function namedError(name: string): Error {
  const error = new Error(name);
  error.name = name;
  return error;
}

function depsFor(world: World): PromotionStepDeps {
  const promotion: ControllerPromotion = {
    demoId: DEMO,
    requestId: 'r1',
    state: world.promotionState,
  };
  return {
    source: {
      async promotions() {
        if (world.controllerDown) throw new Error('no answer');
        return [promotion];
      },
    },
    store: {
      async currentState(demoId) {
        if (demoId === DEMO) return { toState: world.demoState };
        if (demoId === OTHER) return { toState: world.otherState };
        return undefined;
      },
      async transition(_demoId, to) {
        write(world, `state:${to}`);
        world.demoState = to;
      },
      async boundSlot(demoId) {
        return demoId === DEMO ? SLOT : undefined;
      },
      async demosBoundToSlot() {
        return world.boundTo;
      },
      async hostname() {
        return world.label;
      },
      async retireHostname(label) {
        if (world.retired.has(label)) throw namedError('HostnameRetiredError');
        world.retired.add(label);
        write(world, `retire:${label}`);
      },
    },
    publishes: async () => {
      if (world.published === 'unknown') throw new Error('edge unreadable');
      return world.published;
    },
    queue: {
      async takeAndKeep() {
        if (world.stuck) return { kept: 0, empty: false };
        if (world.queued === 0) return { kept: 0, empty: true };
        const kept = world.queued;
        write(world, 'mail');
        world.queued = 0;
        return { kept, empty: false };
      },
    },
    ledger: {
      async heldSince(demoId) {
        return world.holds.get(demoId);
      },
      async setHeldSince(demoId, atMs) {
        world.holds.set(demoId, atMs);
      },
      async clear(demoId) {
        world.holds.delete(demoId);
      },
    },
    nowMs: () => world.now,
    reset: async () => {
      write(world, 'reset');
      return world.slotReply === 'free' ? 'free' : world.slotReply;
    },
    log: () => {},
  };
}

const outcomeOf = (report: { outcomes: ReadonlyMap<string, { status: string; reason: string }> }) =>
  report.outcomes.get(DEMO);

describe('promotion steps', () => {
  it('runs the steps in order for a PROMOTING demo, state last', async () => {
    const world = freshWorld();
    const report = await runPromotionSteps(depsFor(world));
    expect(outcomeOf(report)).toEqual({ status: 'done', reason: '' });
    expect(world.writes).toEqual(['mail', `retire:${LABEL}`, 'reset', 'state:PROMOTED']);
    expect(world.demoState).toBe('PROMOTED');
  });

  it('a demo already PROMOTED is finished: nothing is written and the slot is not reset again', async () => {
    const world = freshWorld({ demoState: 'PROMOTED', queued: 1 });
    const report = await runPromotionSteps(depsFor(world));
    expect(outcomeOf(report)).toEqual({ status: 'done', reason: '' });
    expect(world.writes).toEqual([]);
  });

  it('a name already retired counts as done', async () => {
    const world = freshWorld({ retired: new Set([LABEL]) });
    const report = await runPromotionSteps(depsFor(world));
    expect(outcomeOf(report)?.status).toBe('done');
    expect(world.writes).toEqual(['mail', 'reset', 'state:PROMOTED']);
  });

  it('a reset the broker holds is held for the next pass, and the demo is not yet PROMOTED', async () => {
    const world = freshWorld({ slotReply: 'locked' });
    const report = await runPromotionSteps(depsFor(world));
    expect(outcomeOf(report)).toEqual({ status: 'held', reason: 'reset-locked' });
    expect(world.demoState).toBe('PROMOTING');
    expect(world.writes).not.toContain('state:PROMOTED');
  });

  it('a finished holder of the slot does not block a later demo bound to it', async () => {
    const world = freshWorld({ boundTo: [OTHER, DEMO], otherState: 'PROMOTED' });
    const report = await runPromotionSteps(depsFor(world));
    expect(outcomeOf(report)).toEqual({ status: 'done', reason: '' });
  });

  it('an unfinished other holder of the slot still refuses, before any write', async () => {
    const world = freshWorld({ boundTo: [OTHER, DEMO], otherState: 'PROMOTING' });
    const report = await runPromotionSteps(depsFor(world));
    expect(outcomeOf(report)).toEqual({ status: 'refused', reason: 'slot-rebound' });
    expect(world.writes).toEqual([]);
  });

  it('refuses a slot whose binding names another demo, before any write', async () => {
    const world = freshWorld({ boundTo: ['someone-else'] });
    const report = await runPromotionSteps(depsFor(world));
    expect(outcomeOf(report)).toEqual({ status: 'refused', reason: 'slot-rebound' });
    expect(world.writes).toEqual([]);
  });

  it('refuses a slot with no binding', async () => {
    const world = freshWorld({ boundTo: [] });
    const report = await runPromotionSteps(depsFor(world));
    expect(outcomeOf(report)?.reason).toBe('slot-rebound');
    expect(world.writes).toEqual([]);
  });

  it('refuses a name a live site publishes, before any write', async () => {
    const world = freshWorld({ published: true });
    const report = await runPromotionSteps(depsFor(world));
    expect(outcomeOf(report)).toEqual({ status: 'refused', reason: 'name-published' });
    expect(world.writes).toEqual([]);
  });

  it('refuses a name whose publication cannot be read', async () => {
    const world = freshWorld({ published: 'unknown' });
    const report = await runPromotionSteps(depsFor(world));
    expect(outcomeOf(report)?.reason).toBe('name-unknown');
    expect(world.writes).toEqual([]);
  });

  it.each(['APPROVED', 'FAILED', 'PENDING'])(
    'refuses a promotion in %s, before any write',
    async (state) => {
      const world = freshWorld({ promotionState: state });
      const report = await runPromotionSteps(depsFor(world));
      expect(outcomeOf(report)).toEqual({ status: 'refused', reason: `promotion-${state}` });
      expect(world.writes).toEqual([]);
    }
  );

  it('refuses a demo in a state other than PROMOTING or PROMOTED', async () => {
    const world = freshWorld({ demoState: 'LIVE' });
    const report = await runPromotionSteps(depsFor(world));
    expect(outcomeOf(report)?.reason).toBe('demo-state');
    expect(world.writes).toEqual([]);
  });

  it('a controller that does not answer throws and writes nothing', async () => {
    const world = freshWorld({ controllerDown: true });
    await expect(runPromotionSteps(depsFor(world))).rejects.toBeInstanceOf(
      PromotionSourceUnansweredError
    );
    expect(world.writes).toEqual([]);
  });

  // A process that dies after each write, then runs again, ends in the same place
  // as one that never died.
  it.each([1, 2, 3, 4])('dying after write %i, then running again, finishes the job', async (n) => {
    const world = freshWorld({ dieAfterWrite: n });
    const first = await runPromotionSteps(depsFor(world));
    expect(outcomeOf(first)?.status).toBe('failed');
    world.dieAfterWrite = 0;
    const second = await runPromotionSteps(depsFor(world));
    expect(outcomeOf(second)?.status).toBe('done');
    expect(world.demoState).toBe('PROMOTED');
    expect(world.retired.has(LABEL)).toBe(true);
    expect(world.queued).toBe(0);
    expect(world.writes.filter((w) => w === `retire:${LABEL}`)).toHaveLength(1);
  });

  it('a queue that never empties holds: no retirement, no reset, and the demo stays PROMOTING', async () => {
    const world = freshWorld({ stuck: true });
    const report = await runPromotionSteps(depsFor(world));
    expect(outcomeOf(report)).toEqual({ status: 'held', reason: 'unsent-mail' });
    expect(world.writes).toEqual([]);
    expect(world.demoState).toBe('PROMOTING');
    expect(world.retired.size).toBe(0);
  });

  it('the same held queue, a day later, is reported overdue, and still never reset', async () => {
    const world = freshWorld({ stuck: true });
    await runPromotionSteps(depsFor(world));
    world.now += MAIL_HOLD_MS;
    const report = await runPromotionSteps(depsFor(world));
    expect(outcomeOf(report)).toEqual({ status: 'held', reason: 'unsent-mail-overdue' });
    expect(world.writes).toEqual([]);
    expect(world.demoState).toBe('PROMOTING');
  });

  it('a hold that clears is forgotten, so a later hold counts from its own start', async () => {
    const world = freshWorld({ stuck: true });
    await runPromotionSteps(depsFor(world));
    world.stuck = false;
    world.now += 5;
    expect(outcomeOf(await runPromotionSteps(depsFor(world)))?.status).toBe('done');
    expect(world.holds.has(DEMO)).toBe(false);
  });
});
