/**
 * Each control of the lifecycle worker's pass is proven by sabotage: the same
 * scenario runs against a copy of the real module with one protection removed
 * (RED: the harm happens) and then against the real module (GREEN: it does
 * not). One mechanism is removed at a time.
 */
import { afterAll, describe, expect, it } from 'vitest';
import * as real from '../../src/controlPlaneDemoLifecycle.js';
import { DemoNotClaimedError } from '../../src/controlPlaneDemoProvision.js';
import { lifecycleRig } from '../helpers/lifecycleRig.js';
import { cleanupSabotageTmp, importSabotaged } from '../helpers/sourceSabotage.js';

afterAll(() => {
  cleanupSabotageTmp();
});

type Module = typeof real;

async function sabotaged(target: string, replacement: string): Promise<Module> {
  return importSabotaged<Module>('controlPlaneDemoLifecycle.ts', (source) => {
    if (!source.includes(target)) {
      throw new Error('sabotage target not found in controlPlaneDemoLifecycle.ts: update it');
    }
    // Every occurrence: a read that gates the pass may appear more than once (the bound read does).
    return source.split(target).join(replacement);
  });
}

const D1 = 'demo-1';
const D2 = 'demo-2';

describe('two passes never both provision (the exclusive guard)', () => {
  /** Two passes started together, the first held inside its sweep until the second has had its chance. */
  async function twoOverlappingPasses(mod: Module) {
    const rig = lifecycleRig([D1, D2]);
    let release: () => void = () => undefined;
    rig.store.sweepGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = mod.runLifecyclePass(rig.deps);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const second = mod.runLifecyclePass(rig.deps);
    await new Promise((resolve) => setTimeout(resolve, 0));
    release();
    const reports = await Promise.all([first, second]);
    return { rig, reports };
  }

  it('RED: with the exclusive guard removed, both passes run at once and both write a heartbeat', async () => {
    const mod = await sabotaged('store.exclusive(', '((work) => work())(');
    const { rig, reports } = await twoOverlappingPasses(mod);
    expect(rig.store.maxActive).toBe(2);
    expect(reports.filter((report) => !report.skipped)).toHaveLength(2);
    expect(rig.heartbeats).toHaveLength(2);
  });

  it('GREEN: the real pass lets one run, the other returns skipped, and one heartbeat is written', async () => {
    const { rig, reports } = await twoOverlappingPasses(real);
    expect(rig.store.maxActive).toBe(1);
    expect(reports.filter((report) => report.skipped)).toHaveLength(1);
    expect(rig.heartbeats).toHaveLength(1);
  });
});

describe('a slot already bound is never chosen', () => {
  // The lowest candidate is bound in every case, so a pass that ignores the bindings picks it.
  const CASES: ReadonlyArray<{ bound: number[]; expected: string }> = [
    { bound: [0], expected: '1' },
    { bound: [0, 1], expected: '2' },
    { bound: [0, 1, 2], expected: '3' },
    { bound: [0, 2], expected: '1' },
    { bound: [0, 1, 2, 3, 4], expected: '5' },
  ];

  it.each(CASES)(
    'RED: with the bound-slot check removed, a demo is put on bound slot 0 (bound $bound)',
    async ({ bound }) => {
      const mod = await sabotaged('.find((slot) => !held.has(slot))', '.find(() => true)');
      const rig = lifecycleRig([D1]);
      rig.store.preBound = bound;
      await mod.runLifecyclePass(rig.deps);
      expect(rig.broker.reconciled).toEqual(['0']);
      expect(bound).toContain(Number(rig.broker.reconciled[0]));
    }
  );

  it.each(CASES)(
    'GREEN: the real pass puts the demo on the lowest slot not bound (bound $bound)',
    async ({ bound, expected }) => {
      const rig = lifecycleRig([D1]);
      rig.store.preBound = bound;
      await real.runLifecyclePass(rig.deps);
      expect(rig.broker.reconciled).toEqual([expected]);
      expect(bound).not.toContain(Number(rig.broker.reconciled[0]));
    }
  );

  it('GREEN: every slot bound gives no reconcile at all', async () => {
    const rig = lifecycleRig([D1]);
    rig.store.preBound = [0, 1, 2, 3, 4, 5];
    await real.runLifecyclePass(rig.deps);
    expect(rig.broker.reconciled).toEqual([]);
  });
});

describe('a failed pass writes no heartbeat', () => {
  const STEPS = [
    { step: 'sweep', target: 'await store.sweepStaleProvisioning(staleSeconds)' },
    { step: 'claimed', target: 'await store.claimedDemoIds()' },
    { step: 'bound', target: 'await store.boundSlots()' },
  ] as const;

  it.each(STEPS)(
    'RED: with the failure of the $step step swallowed, the pass ends and a heartbeat says it was healthy',
    async ({ step, target }) => {
      const mod = await sabotaged(target, `${target}.catch(() => [])`);
      const rig = lifecycleRig([D1]);
      rig.store.failOn = step;
      await mod.runLifecyclePass(rig.deps);
      expect(rig.heartbeats).toHaveLength(1);
    }
  );

  it.each(STEPS)(
    'GREEN: the real pass rejects when the $step step fails, and writes no heartbeat',
    async ({ step }) => {
      const rig = lifecycleRig([D1]);
      rig.store.failOn = step;
      await expect(real.runLifecyclePass(rig.deps)).rejects.toThrow();
      expect(rig.heartbeats).toEqual([]);
    }
  );

  it('RED: with the heartbeat written before the work, a pass that then fails has already written one', async () => {
    const mod = await sabotaged(
      'const swept = (await store.sweepStaleProvisioning(staleSeconds)).length;',
      'await deps.writeHeartbeat({ atSeconds: 0, demosHandled: 0 });\n    const swept = (await store.sweepStaleProvisioning(staleSeconds)).length;'
    );
    const rig = lifecycleRig([D1]);
    rig.store.failOn = 'sweep';
    await expect(mod.runLifecyclePass(rig.deps)).rejects.toThrow();
    expect(rig.heartbeats).toHaveLength(1);
  });
});

describe('a demo that throws does not stop the next', () => {
  it("RED: with a demo's thrown error rethrown, the next demo is never provisioned", async () => {
    const mod = await sabotaged(
      'log(`lifecycle: demo threw (${nameOf(error)})`);\n          errored += 1;',
      'throw error;'
    );
    const rig = lifecycleRig([D1, D2]);
    rig.store.requestFails.set(D1, new Error('database went away'));
    await expect(mod.runLifecyclePass(rig.deps)).rejects.toThrow('database went away');
    expect(rig.store.states.get(D2)).toBe('CLAIMED');
  });

  it("RED: with a not-claimed demo's error rethrown, the next demo is never provisioned", async () => {
    const mod = await sabotaged(
      'log(`lifecycle: demo left alone (${error.name})`);\n          left += 1;',
      'throw error;'
    );
    const rig = lifecycleRig([D1, D2]);
    rig.store.requestFails.set(D1, new DemoNotClaimedError(D1, 'LIVE'));
    await expect(mod.runLifecyclePass(rig.deps)).rejects.toThrow();
    expect(rig.store.states.get(D2)).toBe('CLAIMED');
  });

  it('GREEN: the real pass goes on to the next demo after either kind, and ends', async () => {
    const rig = lifecycleRig([D1, D2, 'demo-3']);
    rig.store.requestFails.set(D1, new Error('database went away'));
    rig.store.requestFails.set(D2, new DemoNotClaimedError(D2, 'LIVE'));
    const report = await real.runLifecyclePass(rig.deps);
    expect(report).toMatchObject({ live: 1, errored: 1, left: 1 });
    expect(rig.store.states.get('demo-3')).toBe('LIVE');
    expect(rig.heartbeats).toHaveLength(1);
  });
});

describe("a demo's thrown error reaches the log by name only", () => {
  const SECRET = 'passphrase=plum-river-ladder-47 for prospect@example.com';

  it('RED: with the name replaced by the message, the passphrase and address are logged', async () => {
    const mod = await sabotaged(
      "return error instanceof Error ? error.name : 'non-error';",
      "return error instanceof Error ? error.message : 'non-error';"
    );
    const rig = lifecycleRig([D1]);
    rig.store.requestFails.set(D1, new Error(SECRET));
    await mod.runLifecyclePass(rig.deps);
    expect(rig.logs.join('\n')).toContain('plum-river-ladder-47');
  });

  it('GREEN: the real pass logs the error name and nothing of its message', async () => {
    const rig = lifecycleRig([D1]);
    rig.store.requestFails.set(D1, new Error(SECRET));
    await real.runLifecyclePass(rig.deps);
    expect(rig.logs).toContain('lifecycle: demo threw (Error)');
    expect(rig.logs.join('\n')).not.toContain('plum-river-ladder-47');
    expect(rig.logs.join('\n')).not.toContain('prospect@example.com');
  });
});

describe('a saved request is started by the pass', () => {
  it('RED: with the admission call removed, the request is never started', async () => {
    const mod = await sabotaged(
      "if ((await store.admit(demoId)).state !== 'HELD_BACK') admitted += 1;",
      ''
    );
    const rig = lifecycleRig([D1]);
    rig.store.states.set(D1, 'REQUESTED');
    await mod.runLifecyclePass(rig.deps);
    expect(rig.store.states.get(D1)).toBe('VERIFIED');
  });

  it('GREEN: the real pass begins, admits and provisions it', async () => {
    const rig = lifecycleRig([D1]);
    rig.store.states.set(D1, 'REQUESTED');
    await real.runLifecyclePass(rig.deps);
    expect(rig.store.states.get(D1)).toBe('LIVE');
  });
});
