import { describe, expect, it } from 'vitest';
import { NOW, PromotionWorld } from '../support/promotionWorld.js';

// A death after every write, then a second run, against stand-in hosts that keep their own state
// between runs. Writes counted: the controller's history, its ledger and spool, and each host's own
// effect. Whatever the death point, the demo and the site are never both open, never both closed for
// good, nothing is published without a passed import and a first dump, and nothing is imported twice.

interface Scenario {
  readonly name: string;
  readonly setup: (world: PromotionWorld) => void;
}

const SCENARIOS: readonly Scenario[] = [
  { name: 'a clean promotion', setup: () => undefined },
  {
    name: 'a promotion whose first status after the import is unreadable',
    setup: (w) => {
      w.garbleStatusAfterImport = 'once';
    },
  },
  {
    name: 'a promotion whose import reply is lost',
    setup: (w) => {
      w.loseImportReply = true;
    },
  },
  {
    name: 'a promotion whose first export is busy and whose visitors write when the demo reopens',
    setup: (w) => {
      w.busyExports = 1;
      w.visitorsWriteWhenOpen = true;
    },
  },
];

/** How many writes one uninterrupted move makes, over the passes it needs (the release is sent, then confirmed). */
async function writesOf(scenario: Scenario): Promise<number> {
  const world = new PromotionWorld();
  scenario.setup(world);
  for (let pass = 0; pass < 4; pass += 1) {
    const result = await world.run();
    if (result !== 'died' && result.status === 'complete') break;
  }
  return world.writes;
}

function assertEnd(world: PromotionWorld): void {
  expect(world.invariants()).toEqual([]);
  expect(world.importsRun).toBeLessThanOrEqual(1 + world.resets);
  if (world.promoted) {
    expect(world.published).toBe(true);
    expect(world.demoOpen).toBe(false);
    expect(world.dumpTaken).toBe(true);
    expect(['passed', 'publishing']).toContain(world.tenantRecord);
  } else if (!world.published) {
    // Not promoted and not published: the demo is the customer's again, not closed for good.
    expect(world.demoOpen).toBe(true);
  }
}

for (const scenario of SCENARIOS) {
  const total = await writesOf(scenario);
  describe(`${scenario.name}: a death after each of its ${total} writes`, () => {
    for (let death = 1; death <= total + 1; death += 1) {
      it(`dies after write ${death}, then a second run`, async () => {
        const world = new PromotionWorld();
        scenario.setup(world);
        world.deathAt = death;
        // A death is one-shot (the write count only rises): `dead` is cleared between passes, and the move goes on.
        let finished = false;
        for (let pass = 0; pass < 4; pass += 1) {
          const result = await world.run();
          if (result !== 'died' && result.status === 'complete') finished = true;
          expect(world.invariants()).toEqual([]);
          world.dead = false;
        }
        assertEnd(world);
        if (finished) expect(world.promoted).toBe(true);
      });
    }
  });
}

// Every end is one of two: published, or reopened and approvable again. The approval runs out at each write
// (with and without a first deploy that keeps refusing), and a death at each write is followed by a fresh approval.

function assertWayOut(world: PromotionWorld): void {
  expect(world.invariants()).toEqual([]);
  if (world.promoted) {
    expect(world.published).toBe(true);
    expect(world.demoOpen).toBe(false);
    return;
  }
  // Not published: the demo is the customer's, and the request is marked failed so a new approval can run.
  expect(world.published).toBe(false);
  expect(world.demoOpen).toBe(true);
  expect(world.failedMarks.length).toBeGreaterThan(0);
}

async function passes(world: PromotionWorld, count: number): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await world.run().catch(() => undefined);
    world.dead = false;
  }
}

for (const scenario of SCENARIOS) {
  const total = await writesOf(scenario);
  for (const refusing of [false, true]) {
    describe(`${scenario.name}${refusing ? ', first-deploy refusing' : ''}: the approval expires at each of its ${total} writes`, () => {
      for (let at = 1; at <= total; at += 1) {
        it(`expires at write ${at}`, async () => {
          const world = new PromotionWorld();
          scenario.setup(world);
          world.markEndsApproval = true;
          world.expireAt = at;
          if (refusing) {
            world.onHostCall = (label) => {
              if (label === 'first-deploy' && world.clock.getTime() > NOW.getTime())
                throw new Error('the host is away');
            };
          }
          await passes(world, 6);
          assertWayOut(world);
          // And a fresh approval then runs through.
          if (!world.promoted) {
            world.onHostCall = undefined;
            // The expiry fires once, at its write; a fresh run that reaches that write again must not expire it again.
            world.expireAt = undefined;
            world.freshApproval();
            await passes(world, 6);
            expect(world.promoted).toBe(true);
            expect(world.invariants()).toEqual([]);
          }
        });
      }
    });
  }

  describe(`${scenario.name}: a death after each of its ${total} writes, then a fresh approval`, () => {
    for (let death = 1; death <= total; death += 1) {
      it(`dies after write ${death}, then the owner approves again`, async () => {
        const world = new PromotionWorld();
        scenario.setup(world);
        world.markEndsApproval = true;
        world.deathAt = death;
        await world.run();
        world.dead = false;
        world.freshApproval();
        await passes(world, 6);
        expect(world.invariants()).toEqual([]);
        expect(world.promoted).toBe(true);
        expect(world.importsRun).toBeLessThanOrEqual(1 + world.resets);
      });
    }
  });
}
