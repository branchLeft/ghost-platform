import { describe, expect, it } from 'vitest';
import { createApplyLock } from '../../src/applyLock.js';
import { BumpStateMachine, type BumpState } from '../../src/bumpStateMachine.js';
import type { Colour, ColourHost, SwitchPlan } from '../../src/colourSwitch.js';
import { composeBumpDependencies, type BumpAdapterPorts } from '../../src/bumpAdapter.js';
import type { DrainFlag } from '../../src/drainRevert.js';
import type { TenantDumpResult } from '../../src/verifiedBackup.js';
import { FakeColourHost, type FakeOptions } from './helpers/fakeColourHost.js';

const TENANT = 'tenant-a';
const PLAN: SwitchPlan = { from: 'a', to: 'b', image: 'new-image', restoreImage: 'old-image' };

function goodDump(): TenantDumpResult {
  return {
    tenant: TENANT,
    ok: true,
    exitCode: 0,
    floorTablesSeen: ['posts', 'users'],
    missingFloorTables: [],
    copiesWritten: ['copy-1'],
    error: null,
  };
}

/** One ordered log shared by every fake, so a test asserts the order of calls across ports. */
interface Harness {
  log: string[];
  drainValue: boolean;
  drainWrites: boolean[];
  pages: string[];
  host: FakeColourHost;
}

/** A drain flag whose value the switch sets on prepare (as the real switch would), with optional failing writes. */
function drainFlag(h: Harness, start: boolean, opts: { readThrows?: boolean; writeThrows?: boolean } = {}): DrainFlag {
  h.drainValue = start;
  return {
    read: async () => {
      h.log.push('drain.read');
      if (opts.readThrows) throw new Error('sidecar unreachable');
      return h.drainValue;
    },
    write: async (drained: boolean) => {
      h.log.push(`drain.write:${drained}`);
      h.drainWrites.push(drained);
      if (opts.writeThrows) throw new Error('flag store refused');
      h.drainValue = drained;
    },
  };
}

/** Wraps the host so every call is recorded in the shared log, and the switch's own flag set runs on prepare. */
function recordingHost(h: Harness, onPrepare: () => void, options: FakeOptions): ColourHost {
  const real = new FakeColourHost(['a'], options);
  h.host = real;
  return {
    prepare: async (colour: Colour, image: string) => {
      h.log.push(`host.prepare:${colour}`);
      onPrepare();
      return real.prepare(colour, image);
    },
    runningColours: () => real.runningColours(),
    stop: async (colour: Colour) => {
      h.log.push(`host.stop:${colour}`);
      return real.stop(colour);
    },
    start: async (colour: Colour, image: string) => {
      h.log.push(`host.start:${colour}`);
      return real.start(colour, image);
    },
  };
}

function harness(): Harness {
  return { log: [], drainValue: false, drainWrites: [], pages: [], host: undefined as unknown as FakeColourHost };
}

interface Scenario {
  dump?: () => Promise<TenantDumpResult>;
  drainStart?: boolean;
  drain?: { readThrows?: boolean; writeThrows?: boolean };
  host?: FakeOptions;
}

/** Runs one whole bump through the composed dependencies and returns where it ended. */
async function bump(s: Scenario) {
  const h = harness();
  const dump = s.dump ?? (async () => goodDump());
  const tracedDump = async () => {
    h.log.push('dump');
    return dump();
  };
  const drain = drainFlag(h, s.drainStart ?? false, s.drain);
  const host = recordingHost(h, () => {
    h.drainValue = true; // the switch sets the flag while it runs
  }, s.host ?? {});
  const ok = { ok: true };
  const ports: BumpAdapterPorts = {
    host,
    page: async (reason: string) => {
      h.log.push('page');
      h.pages.push(reason);
    },
    takeDump: tracedDump,
    drain,
    verify: async () => {
      h.log.push('verify');
      return ok;
    },
    awaitApplySettled: async () => ok,
  };
  const deps = composeBumpDependencies(TENANT, PLAN, ports);
  const machine = new BumpStateMachine(deps, createApplyLock(), { bumpId: 'bump-1' });
  const state: BumpState = await machine.run();
  return { state, h };
}

describe('a verified dump is taken first, and the switch waits for it', () => {
  it('a clean bump takes the dump, then drains, switches and verifies, and never writes the flag back', async () => {
    const { state, h } = await bump({});
    expect(state).toBe('done');
    expect(h.log).toEqual([
      'dump',
      'drain.read',
      'host.prepare:b',
      'host.stop:a',
      'host.start:b',
      'verify',
    ]);
    expect(h.drainWrites).toEqual([]);
    expect(h.drainValue).toBe(true); // the switch set it, and the success leaves it so
  });

  it('a dump that fails its floor assertion stops the bump before any switch', async () => {
    const { state, h } = await bump({
      dump: async () => ({ ...goodDump(), missingFloorTables: ['users'] }),
    });
    expect(state).toBe('backup-failed');
    expect(h.log).toEqual(['dump']);
    expect(h.pages).toEqual([]);
  });

  it('a dump that throws stops the bump before any switch', async () => {
    const { state, h } = await bump({
      dump: async () => {
        throw new Error('backup worker unreachable');
      },
    });
    expect(state).toBe('backup-failed');
    expect(h.log).toEqual(['dump']);
  });

  it('a dump of another tenant stops the bump before any switch', async () => {
    const { state, h } = await bump({ dump: async () => ({ ...goodDump(), tenant: 'tenant-b' }) });
    expect(state).toBe('backup-failed');
    expect(h.log).toEqual(['dump']);
  });
});

describe('a failed switch puts the drain flag back, so the old copy serves', () => {
  it('a switch that fails puts the flag back to its value before the bump, after the switch ran', async () => {
    const { state, h } = await bump({ drainStart: false, host: { brokenStart: ['b'] } });
    expect(state).toBe('reverted');
    expect(h.drainWrites).toEqual([false]);
    expect(h.drainValue).toBe(false);
    const writeAt = h.log.indexOf('drain.write:false');
    expect(writeAt).toBeGreaterThan(h.log.indexOf('host.start:b'));
    expect(h.pages).toEqual([]);
  });

  it('a prior drained value is restored as drained, not cleared', async () => {
    const { state, h } = await bump({ drainStart: true, host: { brokenStart: ['b'] } });
    expect(state).toBe('reverted');
    expect(h.drainWrites).toEqual([true]);
    expect(h.drainValue).toBe(true);
  });

  it('a failure to put the flag back ends failed-unsafe and pages, never success', async () => {
    const { state, h } = await bump({ drain: { writeThrows: true }, host: { brokenStart: ['b'] } });
    expect(state).toBe('failed-unsafe');
    expect(h.pages).toHaveLength(1);
    expect(h.pages[0]).toContain('drain flag not put back');
  });

  it('a flag that cannot be read stops the switch from starting at all', async () => {
    const { h } = await bump({ drain: { readThrows: true } });
    expect(h.log).not.toContain('host.prepare:b');
    expect(h.log).not.toContain('host.start:b');
    expect(h.drainWrites).toEqual([]);
  });
});
