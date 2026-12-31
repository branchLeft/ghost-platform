import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTempDir } from '../../src/atomicFile.js';
import {
  DEFAULT_STALE_PROVISIONING_SECONDS,
  HEARTBEAT_FILE,
  freeSlotCount,
  lowestFreeSlot,
  renderHeartbeat,
  runLifecyclePass,
  writeHeartbeat,
} from '../../src/controlPlaneDemoLifecycle.js';
import {
  DemoNotClaimedError,
  DemoRecordMissingError,
} from '../../src/controlPlaneDemoProvision.js';
import { lifecycleRig } from '../helpers/lifecycleRig.js';

const D1 = 'demo-1';
const D2 = 'demo-2';
const D3 = 'demo-3';

describe('lowestFreeSlot', () => {
  it.each([
    [[0, 1, 2], [], 0],
    [[0, 1, 2], [0], 1],
    [[0, 1, 2], [0, 1], 2],
    [[0, 1, 2], [1], 0],
    [[0, 1, 2], [0, 2], 1],
    [[2, 0, 1], [0], 1],
    [[0, 1, 2], [0, 1, 2], undefined],
    [[0, 1], [5, 7], 0],
    [[], [], undefined],
  ])('candidates %j with %j bound gives %j', (candidates, bound, expected) => {
    expect(lowestFreeSlot(candidates, bound)).toBe(expected);
  });
});

describe('freeSlotCount', () => {
  it.each([
    [[0, 1, 2], [], 3],
    [[0, 1, 2], [0, 2], 1],
    [[0, 1], [5, 7], 2],
    [[0, 1], [0, 1], 0],
    [[], [], 0],
  ])('candidates %j with %j bound leaves %j free', (candidates, bound, expected) => {
    expect(freeSlotCount(candidates, bound)).toBe(expected);
  });
});

describe('one pass over the claimed demos', () => {
  it('provisions each claimed demo, in order, on the lowest free slots, and writes the heartbeat', async () => {
    const rig = lifecycleRig([D1, D2, D3]);
    const report = await runLifecyclePass(rig.deps);
    expect(report).toEqual({
      skipped: false,
      swept: 0,
      live: 3,
      failed: 0,
      left: 0,
      errored: 0,
      noFreeSlot: false,
      freeSlots: 3,
      unhealthySlots: 0,
    });
    expect(rig.broker.reconciled).toEqual(['0', '1', '2']);
    expect([...rig.store.bindings]).toEqual([
      [D1, 0],
      [D2, 1],
      [D3, 2],
    ]);
    expect(rig.heartbeats).toHaveLength(1);
    expect(rig.heartbeats[0]?.demosHandled).toBe(3);
  });

  it("writes the heartbeat with the clock's time in whole seconds", async () => {
    const rig = lifecycleRig([]);
    await runLifecyclePass(rig.deps);
    expect(rig.heartbeats).toEqual([
      {
        atSeconds: Math.floor(rig.deps.nowMs() / 1000),
        demosHandled: 0,
        freeSlots: 6,
        unhealthySlots: 0,
      },
    ]);
  });

  it('with nothing claimed, reads the bound slots once for the free count and still writes the heartbeat', async () => {
    const rig = lifecycleRig([]);
    await runLifecyclePass(rig.deps);
    expect(rig.store.calls).toEqual(['exclusive', 'sweep', 'promote', 'claimed', 'bound']);
    expect(rig.heartbeats).toHaveLength(1);
  });

  it('writes into the heartbeat how many candidate slots answer unhealthy at the end of the pass, held or not', async () => {
    const rig = lifecycleRig([D1], {
      slots: [0, 1, 2, 3],
      sick: { '1': 'unhealthy', '3': 'unhealthy' },
    });
    const report = await runLifecyclePass(rig.deps);
    expect(rig.heartbeats[0]?.unhealthySlots).toBe(2);
    expect(report).toMatchObject({ freeSlots: 3, unhealthySlots: 2 });
  });

  it('counts a slot whose status is unanswered or throws as unhealthy, and the pass still ends', async () => {
    const rig = lifecycleRig([D1], {
      slots: [0, 1, 2],
      sick: { '1': 'unanswered', '2': 'throws' },
    });
    const report = await runLifecyclePass(rig.deps);
    expect(report.skipped).toBe(false);
    expect(rig.heartbeats).toHaveLength(1);
    expect(rig.heartbeats[0]?.unhealthySlots).toBe(2);
  });

  it('counts a dead slot that no demo holds as unhealthy and still as free', async () => {
    const rig = lifecycleRig([D1], { slots: [0, 1], sick: { '1': 'unhealthy' } });
    await runLifecyclePass(rig.deps);
    expect(rig.heartbeats[0]).toMatchObject({ freeSlots: 1, unhealthySlots: 1 });
  });

  it('counts a healthy free slot as zero: the broker answers phase free, healthy false, and that is not broken', async () => {
    const rig = lifecycleRig([D1], { slots: [0, 1, 2], sick: { '1': 'free', '2': 'free' } });
    await runLifecyclePass(rig.deps);
    expect(rig.heartbeats[0]).toMatchObject({ freeSlots: 2, unhealthySlots: 0 });
  });

  it('counts a slot the broker shows in phase error as unhealthy, free or held', async () => {
    const rig = lifecycleRig([D1], { slots: [0, 1], sick: { '1': 'error' } });
    await runLifecyclePass(rig.deps);
    expect(rig.heartbeats[0]).toMatchObject({ freeSlots: 1, unhealthySlots: 1 });
  });

  it('writes into the heartbeat how many candidate slots no demo holds at the end of the pass', async () => {
    const full = lifecycleRig([D1, D2, D3], { slots: [0, 1] });
    await runLifecyclePass(full.deps);
    expect(full.heartbeats[0]?.freeSlots).toBe(0);

    const partial = lifecycleRig([D1], { slots: [0, 1, 2, 3] });
    partial.store.preBound = [2];
    await runLifecyclePass(partial.deps);
    expect(partial.heartbeats[0]?.freeSlots).toBe(2);
  });

  it.each([
    [[0], ['1', '2']],
    [
      [0, 1],
      ['2', '3'],
    ],
    [
      [1, 3],
      ['0', '2'],
    ],
    [[2], ['0', '1']],
    [[5], ['0', '1']],
  ])('with slots %j already bound, the two demos get %j', async (preBound, expected) => {
    const rig = lifecycleRig([D1, D2]);
    rig.store.preBound = preBound;
    await runLifecyclePass(rig.deps);
    expect(rig.broker.reconciled).toEqual(expected);
  });

  it('reads the bound slots again after every demo, so a slot just taken is not offered again', async () => {
    const rig = lifecycleRig([D1, D2, D3], { slots: [4, 5] });
    await runLifecyclePass(rig.deps);
    expect(rig.broker.reconciled).toEqual(['4', '5']);
    // One read before each of the three demos, then one more for the free-slot count at the end of the pass.
    expect(rig.store.calls.filter((call) => call === 'bound')).toHaveLength(4);
  });

  it('chooses only from the candidate slots it was given', async () => {
    const rig = lifecycleRig([D1], { slots: [3, 4] });
    rig.store.preBound = [0, 1, 2];
    await runLifecyclePass(rig.deps);
    expect(rig.broker.reconciled).toEqual(['3']);
  });

  it('stops at no free slot, logs it, leaves the rest CLAIMED, and still ends the pass', async () => {
    const rig = lifecycleRig([D1, D2, D3], { slots: [0, 1] });
    const report = await runLifecyclePass(rig.deps);
    expect(report).toMatchObject({ skipped: false, live: 2, noFreeSlot: true });
    expect(rig.logs).toContain('lifecycle: no free slot');
    expect(rig.store.states.get(D3)).toBe('CLAIMED');
    expect(rig.heartbeats).toHaveLength(1);
  });

  it('sweeps stale provisioning before it reads the claimed demos', async () => {
    const rig = lifecycleRig([D1]);
    rig.store.swept = ['stuck-1', 'stuck-2'];
    const report = await runLifecyclePass(rig.deps);
    expect(rig.store.calls.slice(0, 4)).toEqual(['exclusive', 'sweep', 'promote', 'claimed']);
    expect(report).toMatchObject({ swept: 2 });
    expect(rig.logs).toContain('lifecycle: swept 2 stale provisioning');
  });

  it('sweeps at 1800 seconds unless told otherwise', async () => {
    const rig = lifecycleRig([]);
    await runLifecyclePass(rig.deps);
    expect(rig.store.sweepAsked).toEqual([DEFAULT_STALE_PROVISIONING_SECONDS]);
    expect(DEFAULT_STALE_PROVISIONING_SECONDS).toBe(1800);
    const other = lifecycleRig([], { staleProvisioningSeconds: 600 });
    await runLifecyclePass(other.deps);
    expect(other.store.sweepAsked).toEqual([600]);
  });

  it('returns skipped at once, sweeps nothing and writes no heartbeat, when another pass holds the guard', async () => {
    const rig = lifecycleRig([D1]);
    let release: () => void = () => undefined;
    rig.store.sweepGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = runLifecyclePass(rig.deps);
    await Promise.resolve();
    await Promise.resolve();
    const second = await runLifecyclePass(rig.deps);
    expect(second).toEqual({ skipped: true });
    expect(rig.store.calls.filter((call) => call === 'sweep')).toHaveLength(1);
    expect(rig.heartbeats).toEqual([]);
    expect(rig.logs).toContain('lifecycle: another pass is running, skipped');
    release();
    expect(await first).toMatchObject({ skipped: false, live: 1 });
    expect(rig.heartbeats).toHaveLength(1);
  });
});

describe('a cleared place goes to the longest-waiting request', () => {
  it('fills a free place from the waiting list before the pass provisions, in the same pass', async () => {
    const rig = lifecycleRig([D1]);
    rig.store.states.set(D2, 'WAITING');
    const report = await runLifecyclePass(rig.deps);
    expect(rig.store.states.get(D2)).toBe('LIVE');
    expect(report).toMatchObject({ live: 2, left: 0 });
  });

  it('moves the waiting request that has waited longest, and no one further back', async () => {
    const rig = lifecycleRig([], { slots: [0] });
    rig.store.states.set(D1, 'WAITING');
    rig.store.states.set(D2, 'WAITING');
    await runLifecyclePass(rig.deps);
    expect(rig.store.states.get(D1)).toBe('LIVE');
    expect(rig.store.states.get(D2)).toBe('WAITING');
  });
});

describe('an extension the prospect asked for is granted by the pass', () => {
  it('grants each asked extension once, and a later pass grants nothing again', async () => {
    const rig = lifecycleRig([]);
    rig.store.extensionAsks.push(D1, D2);
    const first = await runLifecyclePass(rig.deps);
    expect(rig.store.calls.filter((c) => c.startsWith('grantExtension:'))).toEqual([
      `grantExtension:${D1}`,
      `grantExtension:${D2}`,
    ]);
    expect(first).toMatchObject({ errored: 0 });
    await runLifecyclePass(rig.deps);
    expect(rig.store.calls.filter((c) => c.startsWith('grantExtension:'))).toHaveLength(2);
  });

  it('a refused grant is logged by name only, is not a pass error, and the next demo is still granted', async () => {
    const rig = lifecycleRig([]);
    rig.store.extensionAsks.push(D1, D2);
    rig.store.extensionRefusals.set(D1, new Error('refused for D1 with a secret value'));
    const report = await runLifecyclePass(rig.deps);
    expect(report).toMatchObject({ errored: 0 });
    expect(rig.store.extensionAsks).toEqual([D1]);
    expect(rig.logs.join('\n')).toContain('lifecycle: extension not granted (Error)');
    expect(rig.logs.join('\n')).not.toContain('secret value');
  });
});

describe('one demo does not stop the pass', () => {
  it.each([
    ['no longer CLAIMED', new DemoNotClaimedError(D1, 'LIVE'), 'DemoNotClaimedError'],
    ['no request', new DemoRecordMissingError(D1, 'request'), 'DemoRecordMissingError'],
  ])(
    'a demo that is %s is logged by its reason code and the next is provisioned',
    async (_n, error, name) => {
      const rig = lifecycleRig([D1, D2]);
      rig.store.requestFails.set(D1, error);
      const report = await runLifecyclePass(rig.deps);
      expect(report).toMatchObject({ live: 1, left: 1, errored: 0 });
      expect(rig.logs).toContain(`lifecycle: demo left alone (${name})`);
      expect(rig.store.states.get(D2)).toBe('LIVE');
      expect(rig.heartbeats).toHaveLength(1);
    }
  );

  it('any other throw is logged by name only, never its message, and the next demo goes on', async () => {
    const rig = lifecycleRig([D1, D2]);
    rig.store.requestFails.set(
      D1,
      Object.assign(new Error('prospect@example.com passphrase=plum-river-ladder-47'), {
        name: 'ConnectionResetError',
      })
    );
    const report = await runLifecyclePass(rig.deps);
    expect(report).toMatchObject({ live: 1, errored: 1 });
    expect(rig.logs).toContain('lifecycle: demo threw (ConnectionResetError)');
    expect(rig.logs.join('\n')).not.toContain('plum-river');
    expect(rig.logs.join('\n')).not.toContain('prospect@');
    expect(rig.store.states.get(D2)).toBe('LIVE');
  });

  it('a thrown value that is not an error is logged as such', async () => {
    const rig = lifecycleRig([D1]);
    rig.store.requestFails.set(D1, 'a string with passphrase=secret' as unknown as Error);
    await runLifecyclePass(rig.deps);
    expect(rig.logs).toContain('lifecycle: demo threw (non-error)');
    expect(rig.logs.join('\n')).not.toContain('secret');
  });

  it('counts a demo the step ended FAILED as handled', async () => {
    const rig = lifecycleRig([D1]);
    const failing = {
      ...rig.deps,
      provision: {
        ...rig.deps.provision,
        sendArrival: async () => {
          throw new Error('mail relay is down');
        },
      },
    };
    const report = await runLifecyclePass(failing);
    expect(report).toMatchObject({ live: 0, failed: 1 });
    expect(rig.heartbeats[0]?.demosHandled).toBe(1);
  });
});

describe('a pass that fails writes no heartbeat', () => {
  it.each(['exclusive', 'sweep', 'claimed', 'bound'] as const)(
    'a throw from the %s step fails the pass',
    async (step) => {
      const rig = lifecycleRig([D1]);
      rig.store.failOn = step;
      await expect(runLifecyclePass(rig.deps)).rejects.toThrow();
      expect(rig.heartbeats).toEqual([]);
    }
  );

  it('a heartbeat that cannot be written fails the pass', async () => {
    const rig = lifecycleRig([]);
    const deps = {
      ...rig.deps,
      writeHeartbeat: async () => {
        throw new Error('disk full');
      },
    };
    await expect(runLifecyclePass(deps)).rejects.toThrow('disk full');
  });
});

describe('the heartbeat file', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await makeTempDir('lifecycle-heartbeat-');
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('renders the four gauges in the textfile format', () => {
    const text = renderHeartbeat({
      atSeconds: 1_765_000_000,
      demosHandled: 4,
      freeSlots: 2,
      unhealthySlots: 1,
    });
    expect(text).toContain('branchleft_demo_lifecycle_unhealthy_slots 1\n');
    expect(text).toContain('branchleft_demo_lifecycle_last_pass_timestamp_seconds 1765000000\n');
    expect(text).toContain('branchleft_demo_lifecycle_demos_handled 4\n');
    expect(text).toContain('branchleft_demo_lifecycle_free_slots 2\n');
    expect(text.endsWith('\n')).toBe(true);
  });

  it('writes the textfile, mode 0644, and leaves no temp file', async () => {
    await writeHeartbeat(dir, { atSeconds: 10, demosHandled: 1, freeSlots: 0, unhealthySlots: 0 });
    expect(await readdir(dir)).toEqual([HEARTBEAT_FILE]);
    expect((await stat(join(dir, HEARTBEAT_FILE))).mode & 0o777).toBe(0o644);
    expect(await readFile(join(dir, HEARTBEAT_FILE), 'utf8')).toBe(
      renderHeartbeat({ atSeconds: 10, demosHandled: 1, freeSlots: 0, unhealthySlots: 0 })
    );
  });

  it('is mode 0644 whatever the process umask says', async () => {
    const before = process.umask(0o077);
    try {
      await writeHeartbeat(dir, {
        atSeconds: 10,
        demosHandled: 1,
        freeSlots: 0,
        unhealthySlots: 0,
      });
    } finally {
      process.umask(before);
    }
    expect((await stat(join(dir, HEARTBEAT_FILE))).mode & 0o777).toBe(0o644);
  });

  it('replaces the last one whole', async () => {
    await writeHeartbeat(dir, { atSeconds: 10, demosHandled: 1, freeSlots: 0, unhealthySlots: 0 });
    await writeHeartbeat(dir, { atSeconds: 20, demosHandled: 0, freeSlots: 0, unhealthySlots: 0 });
    expect(await readFile(join(dir, HEARTBEAT_FILE), 'utf8')).toBe(
      renderHeartbeat({ atSeconds: 20, demosHandled: 0, freeSlots: 0, unhealthySlots: 0 })
    );
    expect(await readdir(dir)).toEqual([HEARTBEAT_FILE]);
  });

  it('writes a temp name the exporter would not read, then renames it', async () => {
    await writeFile(join(dir, HEARTBEAT_FILE), 'old');
    await writeHeartbeat(dir, { atSeconds: 30, demosHandled: 2, freeSlots: 0, unhealthySlots: 0 });
    for (const name of await readdir(dir)) expect(name.endsWith('.prom')).toBe(true);
  });

  it('fails, leaving nothing behind, when the directory is not there', async () => {
    const missing = join(dir, 'absent');
    await expect(
      writeHeartbeat(missing, { atSeconds: 1, demosHandled: 0, freeSlots: 0, unhealthySlots: 0 })
    ).rejects.toThrow();
    await mkdir(missing);
    expect(await readdir(missing)).toEqual([]);
  });
});
