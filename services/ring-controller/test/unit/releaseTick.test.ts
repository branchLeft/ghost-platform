import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeTempDir } from '../../src/atomicFile.js';
import { DEFAULT_CALL_DEADLINES } from '../../src/deadlines.js';
import {
  ReleaseProgressCorruptError,
  createFileReleaseProgressStore,
  createMemoryReleaseProgressStore,
  parseProgress,
  serialiseProgress,
  type ReleaseProgress,
  type ReleaseProgressStore,
} from '../../src/releaseProgress.js';
import {
  MAX_RING_MEMBERS,
  ReleaseInFlightError,
  TICK_TIMEOUT_MARGIN,
  TICK_UNIT_TIMEOUT_SECONDS,
  longestTickStepMs,
  runReleaseTick,
  type TickOutcome,
} from '../../src/releaseTick.js';
import { runRelease } from '../../src/ringController.js';
import { DEFAULT_BAKE_MS, RING_ORDER, type RingBakeConfig } from '../../src/rings.js';
import type { TenantStateStore } from '../../src/tenantStateStore.js';
import { CLEAN_ENV, RELEASE, makeFleet, memoryStore } from './helpers/fakeFleet.js';
import { importSabotaged, type Mutation } from './helpers/sourceSabotage.js';

/** The default bakes (15, 15, 30 and 30 minutes), as the issue describes them. */
const DEFAULT_BAKES: RingBakeConfig = {
  'slot-0': { bakeMs: DEFAULT_BAKE_MS['slot-0'] },
  demos: { bakeMs: DEFAULT_BAKE_MS.demos },
  entry: { bakeMs: DEFAULT_BAKE_MS.entry },
  professional: { bakeMs: DEFAULT_BAKE_MS.professional },
};

/** One bump that takes all but a second of the 60 minutes it is allowed. */
const SLOW_BUMP = { 'canary-mysql': { applyTakesMs: DEFAULT_CALL_DEADLINES.bumpMs - 1_000 } };

const TICK_GAP_MS = 5 * 60 * 1000;
const START_MS = 1_000_000;
const TENANTS = ['canary-mysql', 'demo-1', 'entry-1', 'entry-2', 'pro-1', 'pro-2'];

interface Api {
  runReleaseTick: typeof runReleaseTick;
  createMemoryReleaseProgressStore: typeof createMemoryReleaseProgressStore;
}
const REAL: Api = { runReleaseTick, createMemoryReleaseProgressStore };

/** Saves are counted across both stores; at the chosen one the process stops dead, before or after the write lands. */
interface Crash {
  n: number;
  at: number;
  when: 'before' | 'after';
  tripped?: () => void;
}

function stopped(): Promise<never> {
  return new Promise<never>(() => undefined);
}

function crashing<T extends { save(record: never): Promise<void> }>(store: T, crash: Crash): T {
  return {
    ...store,
    save: async (record: never) => {
      crash.n += 1;
      const hit = crash.n === crash.at;
      if (hit && crash.when === 'before') {
        crash.tripped?.();
        return stopped();
      }
      await store.save(record);
      if (hit && crash.when === 'after') {
        crash.tripped?.();
        return stopped();
      }
    },
  };
}

interface Run {
  events: string[];
  outcome: TickOutcome | undefined;
  ticks: number;
  crashes: number;
  saves: number;
  longestTickMs: number;
}

/**
 * A whole release, one process per tick as the oneshot unit runs it: a new
 * fleet each time, the clock carried over plus the timer's gap, and only the
 * two stores shared. At save number `crashAt` the tick stops dead (nothing
 * after that line in that process ever runs) and the next tick is a restart.
 */
async function drive(api: Api, crashAt: number, when: 'before' | 'after'): Promise<Run> {
  const events: string[] = [];
  const tenantBacking: TenantStateStore = memoryStore();
  const progress = api.createMemoryReleaseProgressStore();
  const crash: Crash = { n: 0, at: crashAt, when };
  let clock = START_MS;
  let crashes = 0;
  let longestTickMs = 0;
  for (let ticks = 1; ticks <= 400; ticks += 1) {
    const stoppedHere = new Promise<'crash'>((resolve) => {
      crash.tripped = () => resolve('crash');
    });
    const fleet = makeFleet({
      startMs: clock,
      events,
      store: crashing(tenantBacking, crash),
      tenants: SLOW_BUMP,
    });
    const tick = api.runReleaseTick(
      RELEASE,
      fleet.deps,
      DEFAULT_BAKES,
      CLEAN_ENV,
      crashing(progress, crash)
    );
    const result = await Promise.race([tick, stoppedHere]);
    longestTickMs = Math.max(longestTickMs, fleet.nowMs() - clock);
    clock = fleet.nowMs() + TICK_GAP_MS;
    if (result === 'crash') {
      crashes += 1;
      continue;
    }
    if (result.status === 'completed' || result.status === 'held') {
      return { events, outcome: result, ticks, crashes, saves: crash.n, longestTickMs };
    }
  }
  return { events, outcome: undefined, ticks: 400, crashes, saves: crash.n, longestTickMs };
}

const count = (events: string[], prefix: string, who: string) =>
  events.filter((e) => e === `${prefix}:${who}`).length;

/** What must hold however the release was stopped. Returns what does not. */
function violations(run: Run, crashed: boolean): string[] {
  const bad: string[] = [];
  for (const who of TENANTS) {
    if (count(run.events, 'apply', who) > 1) bad.push(`${who} was bumped twice`);
    if (count(run.events, 'record', who) > 1) bad.push(`${who} was recorded twice`);
  }
  if (run.outcome === undefined) {
    bad.push('the release never reached an end');
  } else if (run.outcome.status === 'completed') {
    for (const who of TENANTS) {
      if (count(run.events, 'apply', who) !== 1) bad.push(`${who} was not bumped once`);
      if (count(run.events, 'record', who) !== 1) bad.push(`${who} was not recorded once`);
      if (count(run.events, 'stop-old', who) < 1)
        bad.push(`${who} was left with a bake window open`);
    }
    for (let i = 0; i < TENANTS.length - 1; i += 1) {
      const next = run.events.indexOf(`apply:${TENANTS[i + 1] as string}`);
      const ringClosed = run.events.indexOf(`stop-old:${TENANTS[i] as string}`);
      const sameRing = TENANTS[i] === 'entry-1' || TENANTS[i] === 'pro-1';
      if (!sameRing && next < ringClosed)
        bad.push(`ring order broke at ${TENANTS[i + 1] as string}`);
    }
  } else if (run.outcome.status === 'held') {
    if (!crashed) bad.push('a release with no stop was held');
    if (!['bump-not-done', 'promotion-record-failed'].includes(run.outcome.reason)) {
      bad.push(`held for an unexpected reason: ${run.outcome.reason}`);
    }
  }
  return bad;
}

async function sweep(api: Api): Promise<{ total: number; bad: string[] }> {
  const clean = await drive(api, Number.MAX_SAFE_INTEGER, 'before');
  expect(clean.outcome).toEqual({ status: 'completed' });
  const bad: string[] = [];
  for (let at = 1; at <= clean.saves; at += 1) {
    for (const when of ['before', 'after'] as const) {
      const run = await drive(api, at, when);
      for (const v of violations(run, true)) bad.push(`save ${at} ${when}: ${v}`);
    }
  }
  return { total: clean.saves, bad };
}

describe('a whole release, one bounded step per tick', () => {
  it('completes across ticks with every ring bumped once and no tick near the unit timeout', async () => {
    const run = await drive(REAL, Number.MAX_SAFE_INTEGER, 'before');

    expect(run.outcome).toEqual({ status: 'completed' });
    expect(violations(run, false)).toEqual([]);
    // The 60-minute bump is the longest step, and it fits the unit's timeout with room.
    expect(run.longestTickMs).toBeGreaterThan(55 * 60 * 1000);
    expect(run.longestTickMs).toBeLessThan(TICK_UNIT_TIMEOUT_SECONDS * 1000);
  });

  it('is the red this fixes: the same release in one call outruns the old 30-minute unit', async () => {
    const fleet = makeFleet({ startMs: START_MS, tenants: SLOW_BUMP });
    const outcome = await runRelease(RELEASE, fleet.deps, DEFAULT_BAKES, CLEAN_ENV);

    expect(outcome).toEqual({ status: 'completed' });
    expect(fleet.nowMs() - START_MS).toBeGreaterThan(1800 * 1000);
  });

  it('survives a stop at every save, before and after it lands, with nothing repeated or skipped', async () => {
    const { total, bad } = await sweep(REAL);

    expect(total).toBeGreaterThan(30);
    expect(bad).toEqual([]);
  }, 120_000);

  it('opens a bake window only when the last member is done, and waits without changing anything', async () => {
    const progress = createMemoryReleaseProgressStore();
    const fleet = makeFleet({ startMs: START_MS, members: { 'slot-0': [] } });
    const tick = () => runReleaseTick(RELEASE, fleet.deps, DEFAULT_BAKES, CLEAN_ENV, progress);
    await tick(); // started
    await tick(); // gates
    await tick(); // enter slot-0, empty: the window opens on entry
    const before = progress.text();
    const outcome = await tick();

    expect(outcome).toEqual({
      status: 'waiting',
      until: START_MS + DEFAULT_BAKE_MS['slot-0'],
    });
    expect(progress.text()).toBe(before);
  });
});

describe('the unit timeout', () => {
  it('is above the longest step a tick can take, with margin, and above one 60-minute bump', () => {
    const longest = longestTickStepMs();

    expect(longest).toBeGreaterThanOrEqual(DEFAULT_CALL_DEADLINES.bumpMs);
    expect(longest * TICK_TIMEOUT_MARGIN).toBeLessThanOrEqual(TICK_UNIT_TIMEOUT_SECONDS * 1000);
    expect(TICK_UNIT_TIMEOUT_SECONDS).toBeGreaterThan(1800);
  });

  it('holds a ring larger than the one the timeout was sized for, before anything is bumped', async () => {
    const big = Array.from({ length: MAX_RING_MEMBERS + 1 }, (_, i) => ({
      tenantId: `t-${i}`,
      engine: 'sqlite' as const,
    }));
    const fleet = makeFleet({ members: { 'slot-0': big } });
    const progress = createMemoryReleaseProgressStore();
    let outcome: TickOutcome = { status: 'advanced', step: '' };
    for (let i = 0; i < 4; i += 1) {
      outcome = await runReleaseTick(RELEASE, fleet.deps, DEFAULT_BAKES, CLEAN_ENV, progress);
    }

    expect(outcome).toMatchObject({ status: 'held', at: 'slot-0', reason: 'probe-failed' });
    expect(fleet.bumpOrder()).toEqual([]);
  });
});

describe('a release that is not the one saved', () => {
  it('is refused while another is part-way through, and the saved one is left alone', async () => {
    const progress = createMemoryReleaseProgressStore();
    const fleet = makeFleet();
    await runReleaseTick(RELEASE, fleet.deps, DEFAULT_BAKES, CLEAN_ENV, progress);
    const saved = progress.text();

    await expect(
      runReleaseTick(
        { ...RELEASE, digest: 'sha256:another' },
        fleet.deps,
        DEFAULT_BAKES,
        CLEAN_ENV,
        progress
      )
    ).rejects.toBeInstanceOf(ReleaseInFlightError);
    expect(progress.text()).toBe(saved);
  });

  it('starts fresh once the saved release has ended', async () => {
    const progress = createMemoryReleaseProgressStore();
    const fleet = makeFleet({ members: { 'slot-0': [], demos: [], entry: [], professional: [] } });
    const zero = { bakeMs: 0 };
    const config = { 'slot-0': zero, demos: zero, entry: zero, professional: zero };
    // slot-0 empty means no MySQL canary, so entry holds: the release ends held.
    let outcome: TickOutcome = { status: 'advanced', step: '' };
    for (let i = 0; i < 20 && outcome.status === 'advanced'; i += 1) {
      outcome = await runReleaseTick(RELEASE, fleet.deps, config, CLEAN_ENV, progress);
    }
    expect(outcome).toMatchObject({ status: 'held', reason: 'no-mysql-in-ring-0' });

    const next = await runReleaseTick(
      { ...RELEASE, digest: 'sha256:the-next' },
      fleet.deps,
      config,
      CLEAN_ENV,
      progress
    );
    expect(next).toEqual({ status: 'advanced', step: 'started' });
    expect((await progress.load())?.digest).toBe('sha256:the-next');
  });
});

describe('a hold is raised at least once', () => {
  it('is raised again by the next tick when the sink failed the first time, and then only once', async () => {
    const progress = createMemoryReleaseProgressStore();
    let fail = true;
    const raised: string[] = [];
    const fleet = makeFleet({
      gates: (digest) => ({ digest, results: [{ name: 'smoke', ok: false }] }),
      hold: async (held) => {
        if (fail) throw new Error('sink down');
        raised.push(held.reason);
      },
    });
    const tick = () => runReleaseTick(RELEASE, fleet.deps, DEFAULT_BAKES, CLEAN_ENV, progress);
    await tick(); // started
    await expect(tick()).rejects.toThrow('sink down');
    expect((await progress.load())?.phase).toBe('held');
    fail = false;
    const again = await tick();
    const third = await tick();

    expect(again).toMatchObject({ status: 'held', reason: 'gate-red' });
    expect(third).toEqual(again);
    expect(raised).toEqual(['gate-red']);
  });
});

function sampleProgress(): ReleaseProgress {
  return {
    format: 1,
    seq: 4,
    digest: RELEASE.digest,
    version: RELEASE.version,
    phase: 'ring-bump',
    ringIndex: 1,
    mysqlCanaryReady: true,
    ringStartedAt: START_MS,
    members: [{ tenantId: 'demo-1', engine: 'sqlite', bump: 'pending', promotion: 'pending' }],
  };
}

/** Damage that leaves the file loadable as text, which is the kind that matters. */
const CORRUPTIONS: Record<string, (text: string) => string> = {
  empty: () => '',
  'torn after the record': (t) => t.split('\n')[0] as string,
  'checksum cut short': (t) => t.slice(0, -10) + '\n',
  'a value changed, checksum left': (t) => t.replace('"ringIndex":1', '"ringIndex":3'),
  'not JSON': () => 'not json\nabc\n',
  garbage: () => '\u0000\u0000\u0000',
};

function wrongShape(change: (o: Record<string, unknown>) => void): string {
  const o = JSON.parse(JSON.stringify(sampleProgress())) as Record<string, unknown>;
  change(o);
  // Re-sign it, so only the shape is wrong.
  return resign(JSON.stringify(o));
}

function resign(body: string): string {
  return `${body}\n${sha256(body)}\n`;
}

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

const WRONG_SHAPES: Record<string, string> = {
  'an unknown format': wrongShape((o) => (o.format = 2)),
  'an unknown phase': wrongShape((o) => (o.phase = 'sleeping')),
  'a ring outside the rings': wrongShape((o) => (o.ringIndex = RING_ORDER.length)),
  'a held phase with no hold': wrongShape((o) => (o.phase = 'held')),
  'a bake with no end': wrongShape((o) => (o.phase = 'ring-bake')),
  'a member with an unknown step': wrongShape((o) => {
    (o.members as { bump: string }[])[0]!.bump = 'maybe';
  }),
  'a promotion before its bump': wrongShape((o) => {
    (o.members as { promotion: string }[])[0]!.promotion = 'recorded';
  }),
};

describe('a saved progress that cannot be trusted', () => {
  const damaged = {
    ...Object.fromEntries(
      Object.entries(CORRUPTIONS).map(([name, damage]) => [
        name,
        damage(createMemoryReleaseProgressStore(sampleProgress()).text() as string),
      ])
    ),
    ...WRONG_SHAPES,
  };

  it.each(Object.entries(damaged))('is refused, with nothing run: %s', async (_name, text) => {
    const progress = createMemoryReleaseProgressStore();
    progress.setText(text);
    const events: string[] = [];
    const fleet = makeFleet({ events });

    await expect(
      runReleaseTick(RELEASE, fleet.deps, DEFAULT_BAKES, CLEAN_ENV, progress)
    ).rejects.toBeInstanceOf(ReleaseProgressCorruptError);
    expect(events).toEqual([]);
    expect(fleet.calls).toEqual({ newBump: 0, runGates: 0, health: 0, reportedErrors: 0 });
    expect(progress.text()).toBe(text);
  });

  it('is refused from a real file, and the file is left as it was', async () => {
    const dir = await makeTempDir('release-progress-');
    const path = join(dir, 'release-progress.json');
    await writeFile(path, damaged['a value changed, checksum left'] as string);
    const fleet = makeFleet();

    await expect(
      runReleaseTick(
        RELEASE,
        fleet.deps,
        DEFAULT_BAKES,
        CLEAN_ENV,
        createFileReleaseProgressStore(path)
      )
    ).rejects.toBeInstanceOf(ReleaseProgressCorruptError);
    expect(await readFile(path, 'utf8')).toBe(damaged['a value changed, checksum left']);
    expect(fleet.calls.runGates).toBe(0);
  });
});

const HELD = {
  status: 'held',
  at: 'demos',
  reason: 'unhealthy',
  digest: RELEASE.digest,
  version: RELEASE.version,
  tenantId: 'demo-1',
  detail: 'why',
};

const SHAPE_CASES: Record<string, (o: Record<string, unknown>) => void> = {
  'a seq of zero': (o) => (o.seq = 0),
  'a fractional seq': (o) => (o.seq = 1.5),
  'no digest': (o) => (o.digest = ''),
  'no version': (o) => delete o.version,
  'a ring index that is not a number': (o) => (o.ringIndex = 'one'),
  'a negative ring index': (o) => (o.ringIndex = -1),
  'a flag that is not a boolean': (o) => (o.mysqlCanaryReady = 'yes'),
  'members that are not a list': (o) => (o.members = {}),
  'a member that is not an object': (o) => (o.members = ['demo-1']),
  'a member with no tenant': (o) =>
    (o.members = [{ engine: 'sqlite', bump: 'done', promotion: 'pending' }]),
  'a member with no engine': (o) =>
    (o.members = [{ tenantId: 'a', bump: 'done', promotion: 'pending' }]),
  'a member with an unknown promotion': (o) =>
    (o.members = [{ tenantId: 'a', engine: 'sqlite', bump: 'done', promotion: 'x' }]),
  'a start time that is not a number': (o) => (o.ringStartedAt = 'noon'),
  'a bump phase with no start time': (o) => delete o.ringStartedAt,
  'a bake end that is not a number': (o) => (o.bakeEndsAt = 'later'),
  'a hold with no flag': (o) => {
    o.phase = 'held';
    o.held = HELD;
  },
  'a flag with no hold': (o) => (o.holdRaised = true),
  'a hold flag that is not a boolean': (o) => {
    o.phase = 'held';
    o.held = HELD;
    o.holdRaised = 'yes';
  },
  'a hold that is not an object': (o) => {
    o.phase = 'held';
    o.held = 'held';
    o.holdRaised = false;
  },
  'a hold in an unknown place': (o) => {
    o.phase = 'held';
    o.held = { ...HELD, at: 'moon' };
    o.holdRaised = false;
  },
  'a hold with an unknown reason': (o) => {
    o.phase = 'held';
    o.held = { ...HELD, reason: 'because' };
    o.holdRaised = false;
  },
  'a hold with no digest': (o) => {
    o.phase = 'held';
    o.held = { ...HELD, digest: 1 };
    o.holdRaised = false;
  },
  'a hold with a tenant that is not a string': (o) => {
    o.phase = 'held';
    o.held = { ...HELD, tenantId: 1 };
    o.holdRaised = false;
  },
  'a hold with detail that is not a string': (o) => {
    o.phase = 'held';
    o.held = { ...HELD, detail: 1 };
    o.holdRaised = false;
  },
  'a promote phase with a bump not done': (o) => {
    o.phase = 'ring-promote';
    o.bakeEndsAt = 1;
  },
  'a bump phase with a promotion begun': (o) => {
    o.members = [{ tenantId: 'a', engine: 'sqlite', bump: 'done', promotion: 'recorded' }];
  },
  'a record that is an array': () => undefined,
};

describe('a saved progress with the wrong shape', () => {
  it.each(Object.entries(SHAPE_CASES).filter(([name]) => name !== 'a record that is an array'))(
    'is refused: %s',
    (_name, change) => {
      expect(() => parseProgress(wrongShape(change))).toThrow(ReleaseProgressCorruptError);
    }
  );

  it('refuses a record that is an array, and accepts a valid hold and a valid round trip', () => {
    expect(() => parseProgress(resign('[]'))).toThrow(ReleaseProgressCorruptError);
    const held = {
      ...sampleProgress(),
      phase: 'held' as const,
      held: HELD as ReleaseProgress['held'],
      holdRaised: false,
    };
    expect(parseProgress(serialiseProgress(held))).toEqual(held);
    expect(parseProgress(serialiseProgress(sampleProgress()))).toEqual(sampleProgress());
  });
});

describe('the progress file', () => {
  it('round-trips, leaves no temporary file, and mode 0600', async () => {
    const dir = await makeTempDir('release-progress-');
    const path = join(dir, 'sub', 'release-progress.json');
    const store = createFileReleaseProgressStore(path);

    expect(await store.load()).toBeUndefined();
    await store.save(sampleProgress());

    expect(await store.load()).toEqual(sampleProgress());
    expect(await readdir(join(dir, 'sub'))).toEqual(['release-progress.json']);
    const { mode } = await import('node:fs/promises').then((m) => m.stat(path));
    expect(mode & 0o777).toBe(0o600);
  });

  it('refuses to go backwards, so a stale writer cannot undo a step', async () => {
    const dir = await makeTempDir('release-progress-');
    const store: ReleaseProgressStore = createFileReleaseProgressStore(join(dir, 'p.json'));
    await store.save(sampleProgress());

    await expect(store.save({ ...sampleProgress(), seq: 3 })).rejects.toBeInstanceOf(
      ReleaseProgressCorruptError
    );
    expect((await store.load())?.seq).toBe(4);
  });
});

const ZERO = { bakeMs: 0 };
const ZERO_BAKES: RingBakeConfig = { 'slot-0': ZERO, demos: ZERO, entry: ZERO, professional: ZERO };

/** Ticks until the release ends or stops moving, one fresh process per tick. */
async function toTheEnd(
  options: Parameters<typeof makeFleet>[0],
  progress: ReleaseProgressStore,
  config: RingBakeConfig = ZERO_BAKES,
  release = RELEASE
) {
  const events: string[] = [];
  const store = memoryStore();
  let clock = START_MS;
  let outcome: TickOutcome = { status: 'advanced', step: '' };
  const holds: string[] = [];
  const fleets: ReturnType<typeof makeFleet>[] = [];
  for (let i = 0; i < 200 && outcome.status === 'advanced'; i += 1) {
    const fleet = makeFleet({ ...options, startMs: clock, events, store });
    fleets.push(fleet);
    outcome = await runReleaseTick(release, fleet.deps, config, CLEAN_ENV, progress);
    clock = fleet.nowMs() + TICK_GAP_MS;
    holds.push(...fleet.holds.map((h) => h.reason));
  }
  return { outcome, events, holds, store };
}

describe('how a release ends held, one tick at a time', () => {
  const fresh = () => createMemoryReleaseProgressStore();

  it('holds a release that needs consent at preflight, without running the gates', async () => {
    const run = await toTheEnd({}, fresh(), ZERO_BAKES, { ...RELEASE, route: 'consent' });

    expect(run.outcome).toMatchObject({
      status: 'held',
      at: 'preflight',
      reason: 'consent-required',
    });
    expect(run.holds).toEqual(['consent-required']);
  });

  it('holds when the gates do not run, and when they are for another digest', async () => {
    const threw = await toTheEnd({ runGatesThrows: true }, fresh());
    const other = await toTheEnd({ gates: () => ({ digest: 'x', results: [] }) }, fresh());

    expect(threw.outcome).toMatchObject({ status: 'held', at: 'gates', reason: 'gate-red' });
    expect(other.outcome).toMatchObject({ status: 'held', reason: 'gate-digest-mismatch' });
  });

  it('holds when a ring cannot be listed', async () => {
    const run = await toTheEnd(
      {
        listMembers: async () => {
          throw new Error('no source');
        },
      },
      fresh()
    );

    expect(run.outcome).toMatchObject({ status: 'held', at: 'slot-0', reason: 'probe-failed' });
    expect(run.events).toEqual([]);
  });

  it('holds a bump that fails, and bumps nothing after it', async () => {
    const run = await toTheEnd({ tenants: { 'canary-mysql': { applyOk: false } } }, fresh());

    expect(run.outcome).toMatchObject({ reason: 'bump-not-done', tenantId: 'canary-mysql' });
    expect(run.events.filter((e) => e.startsWith('apply:'))).toEqual(['apply:canary-mysql']);
  });

  it('reverts a tenant that regressed in the bake, and holds', async () => {
    const run = await toTheEnd(
      {
        health: (id) =>
          id === 'entry-1' ? { healthy: false } : { healthy: true, reportedDigest: RELEASE.digest },
      },
      fresh()
    );

    expect(run.outcome).toMatchObject({ reason: 'unhealthy', at: 'entry', tenantId: 'entry-1' });
    expect(run.events).toContain('revert:entry-1');
    expect(run.events).not.toContain('apply:pro-1');
  });

  it('reverts nothing when a probe merely failed, and holds', async () => {
    const run = await toTheEnd(
      {
        health: async (id) => {
          if (id === 'demo-1') throw new Error('probe host down');
          return { healthy: true, reportedDigest: RELEASE.digest };
        },
      },
      fresh()
    );

    expect(run.outcome).toMatchObject({ reason: 'probe-failed', at: 'demos' });
    expect(run.events.filter((e) => e.startsWith('revert:'))).toEqual([]);
  });

  it('holds on a reported error, and notes a revert that failed', async () => {
    const run = await toTheEnd(
      {
        reportedErrors: (id) => (id === 'entry-2' ? ['boom'] : []),
        tenants: { 'entry-2': { stall: { step: 'revert', ms: 50 } } },
        deadlines: { revertMs: 10 },
      },
      fresh()
    );

    expect(run.outcome).toMatchObject({ reason: 'reported-error', tenantId: 'entry-2' });
    expect((run.outcome as { detail?: string }).detail).toContain('revert failed');
  });

  it('holds when the promotion record is not written, with the old colour still running', async () => {
    const run = await toTheEnd(
      {
        recordPromotion: async () => {
          throw new Error('log refused');
        },
      },
      fresh()
    );

    expect(run.outcome).toMatchObject({
      reason: 'promotion-record-failed',
      tenantId: 'canary-mysql',
    });
    expect(run.events.filter((e) => e.startsWith('stop-old:'))).toEqual([]);
  });

  it('holds when closing a bake window misses its deadline, or ends short of closed', async () => {
    const run = await toTheEnd(
      {
        tenants: { 'canary-mysql': { stall: { step: 'stopOld', ms: 50 } } },
        deadlines: { closeBakeWindowMs: 10 },
      },
      fresh()
    );

    expect(run.outcome).toMatchObject({ reason: 'bump-not-done', tenantId: 'canary-mysql' });
  });

  it('refuses to reach a MySQL-gated ring with no MySQL canary, and says so once', async () => {
    const run = await toTheEnd(
      { members: { 'slot-0': [{ tenantId: 'canary-sqlite', engine: 'sqlite' }] } },
      fresh()
    );

    expect(run.outcome).toMatchObject({ reason: 'no-mysql-in-ring-0', at: 'entry' });
    expect(run.holds).toEqual(['no-mysql-in-ring-0']);
  });
});

describe('a resume that finds the file mid-step', () => {
  const base = (): ReleaseProgress => ({
    format: 1,
    seq: 10,
    digest: RELEASE.digest,
    version: RELEASE.version,
    phase: 'ring-promote',
    ringIndex: 0,
    mysqlCanaryReady: false,
    ringStartedAt: START_MS,
    bakeEndsAt: START_MS,
    members: [{ tenantId: 'canary-mysql', engine: 'mysql', bump: 'done', promotion: 'recording' }],
  });

  it('holds a promotion left at "recording" instead of recording it again', async () => {
    const run = await toTheEnd({}, createMemoryReleaseProgressStore(base()));

    expect(run.outcome).toMatchObject({
      reason: 'promotion-record-failed',
      tenantId: 'canary-mysql',
    });
    expect(run.events.filter((e) => e.startsWith('record:'))).toEqual([]);
  });

  it('holds a bump left at "bumping" when the tenant has no record of finishing it', async () => {
    const progress: ReleaseProgress = {
      ...base(),
      phase: 'ring-bump',
      members: [
        { tenantId: 'canary-mysql', engine: 'mysql', bump: 'bumping', promotion: 'pending' },
      ],
    };
    const run = await toTheEnd({}, createMemoryReleaseProgressStore(progress));

    expect(run.outcome).toMatchObject({ reason: 'bump-not-done', tenantId: 'canary-mysql' });
    expect(run.events.filter((e) => e.startsWith('apply:'))).toEqual([]);
  });

  it('holds when the stopped bump cannot be read back', async () => {
    const progress: ReleaseProgress = {
      ...base(),
      phase: 'ring-bump',
      members: [
        { tenantId: 'canary-mysql', engine: 'mysql', bump: 'bumping', promotion: 'pending' },
      ],
    };
    const store = createMemoryReleaseProgressStore(progress);
    const fleet = makeFleet();
    const deps = {
      ...fleet.deps,
      reopenBump: async () => {
        throw new Error('record unreadable');
      },
    };

    const outcome = await runReleaseTick(RELEASE, deps, ZERO_BAKES, CLEAN_ENV, store);

    expect(outcome).toMatchObject({ reason: 'bump-not-done' });
    expect((outcome as { detail?: string }).detail).toContain('record unreadable');
  });

  it('holds a bump phase with nobody left to bump, rather than trust the file', async () => {
    const progress: ReleaseProgress = {
      ...base(),
      phase: 'ring-bump',
      members: [{ tenantId: 'canary-mysql', engine: 'mysql', bump: 'done', promotion: 'pending' }],
    };
    const run = await toTheEnd({}, createMemoryReleaseProgressStore(progress));

    expect(run.outcome).toMatchObject({ reason: 'bump-not-done' });
  });
});

/** The tick from a copy of `src/` with the mutations applied, over the real progress store. */
async function sabotagedTick(mutations: Mutation[]): Promise<Api> {
  const mod = await importSabotaged<Pick<Api, 'runReleaseTick'>>('releaseTick.ts', mutations);
  return { runReleaseTick: mod.runReleaseTick, createMemoryReleaseProgressStore };
}

describe('sabotage: each control is proven by breaking it', () => {
  it('without the write-ahead before a bump, a stop inside it bumps the tenant twice', async () => {
    const api = await sabotagedTick([
      {
        file: 'releaseTick.ts',
        find: "const writing = withMember(progress, index, { bump: 'bumping' });\n  await tick.store.save(writing);",
        replace: 'const writing = progress;',
      },
    ]);
    const { bad } = await sweep(api);

    expect(bad.some((line) => line.includes('was bumped twice'))).toBe(true);
  }, 120_000);

  it('without the write-ahead before a promotion record, a stop inside it records twice', async () => {
    const api = await sabotagedTick([
      {
        file: 'releaseTick.ts',
        find: "current = withMember(progress, index, { promotion: 'recording' });\n    await tick.store.save(current);",
        replace: 'current = progress;',
      },
    ]);
    const { bad } = await sweep(api);

    expect(bad.some((line) => line.includes('was recorded twice'))).toBe(true);
  }, 120_000);

  it('without the checksum check, a changed file is run on instead of refused', async () => {
    const mod = await importSabotaged<{
      createMemoryReleaseProgressStore: typeof createMemoryReleaseProgressStore;
    }>('releaseProgress.ts', [
      {
        file: 'releaseProgress.ts',
        find: "if (checksumOf(body) !== sum) return refuse('the checksum does not match');",
        replace: '',
      },
    ]);
    const progress = mod.createMemoryReleaseProgressStore();
    progress.setText(damaged_changed());
    const fleet = makeFleet();

    const outcome = await runReleaseTick(RELEASE, fleet.deps, DEFAULT_BAKES, CLEAN_ENV, progress);

    // It acts on a ring index nobody saved: the corruption is not seen.
    expect(outcome).toMatchObject({ status: 'advanced' });
  });

  it('with a progress store that treats a bad file as empty, the release starts over', async () => {
    const mod = await importSabotaged<{
      createMemoryReleaseProgressStore: typeof createMemoryReleaseProgressStore;
    }>('releaseProgress.ts', [
      {
        file: 'releaseProgress.ts',
        find: 'return text === undefined ? undefined : parseProgress(text);',
        replace:
          'try { return text === undefined ? undefined : parseProgress(text); } catch { return undefined; }',
      },
    ]);
    const progress = mod.createMemoryReleaseProgressStore();
    progress.setText('not json\nabc\n');
    const fleet = makeFleet();

    const outcome = await runReleaseTick(RELEASE, fleet.deps, DEFAULT_BAKES, CLEAN_ENV, progress);

    expect(outcome).toEqual({ status: 'advanced', step: 'started' });
  });
});

function damaged_changed(): string {
  const text = createMemoryReleaseProgressStore(sampleProgress()).text() as string;
  return text.replace('"phase":"ring-bump"', '"phase":"ring-enter"');
}
