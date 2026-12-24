import { describe, expect, it } from 'vitest';
import type { StateRecord, StateStore } from '../../src/executePorts.js';
import type { TableRelease } from '../../src/nextMove.js';
import {
  parseSiteStatus,
  runRolloutPass,
  soleWriterProblem,
  type RolloutHost,
  type RolloutResult,
  type RolloutSite,
  type RolloutSettings,
} from '../../src/siteRollout.js';
import { decide, type TableSite } from '../../src/nextMove.js';

const F0 = `sha256:${'0'.repeat(64)}`;
const F1 = `sha256:${'1'.repeat(64)}`;
const T0 = Date.parse('2026-12-24T09:00:00Z');
const GO_BACK = 100;
const SETTINGS: RolloutSettings = { enabled: true, goBackAfterMs: GO_BACK };
const RELEASE: TableRelease = { digest: F1, version: '6.85.1', releasedAt: T0 - 5000 };
const SITES: RolloutSite[] = [
  { slug: 'site-a', tenantId: 'tenant-a', status: 'ready', firstDigest: F0 },
  { slug: 'site-b', tenantId: 'tenant-b', status: 'ready', firstDigest: F0 },
];

/**
 * The fake host: each site runs one digest and reports one health. A deploy of F1 leaves the site
 * unhealthy when `badRelease` is set; a deploy that `keepOnDeploy` ignores leaves the site where it
 * was (the host did not take the image). Every deploy and prepare is recorded.
 */
class World implements RolloutHost {
  readonly running = new Map<string, string>(SITES.map((s) => [s.slug, F0]));
  readonly health = new Map<string, string>(SITES.map((s) => [s.slug, 'healthy']));
  readonly deploys: string[] = [];
  readonly prepares: string[] = [];
  badRelease = false;
  keepOnDeploy = false;
  prepareFails = false;
  silent = new Set<string>();

  async status(slug: string): Promise<string> {
    if (this.silent.has(slug)) throw new Error('no answer');
    return `claimed-here=yes\nhealth=${this.health.get(slug) ?? 'none'}\nrunning=${this.running.get(slug) ?? 'unknown'}\n`;
  }

  async prepare(slug: string, digest: string): Promise<void> {
    this.prepares.push(`${slug}:${digest === F1 ? 'new' : 'old'}`);
    if (this.prepareFails) throw new Error('the offline proof was not confirmed');
  }

  async deploy(slug: string, digest: string): Promise<void> {
    this.deploys.push(`${slug}:${digest === F1 ? 'new' : 'old'}`);
    if (this.keepOnDeploy) return;
    this.running.set(slug, digest);
    this.health.set(slug, this.badRelease && digest === F1 ? 'unhealthy' : 'healthy');
  }
}

/** The step file, in memory. `crashAfter` makes the Nth append persist and then throw: a kill. */
class Crash extends Error {}
class Store implements StateStore {
  readonly records: StateRecord[] = [];
  appends = 0;
  crashAfter: number | null = null;
  async readAll(): Promise<readonly StateRecord[]> {
    return [...this.records];
  }
  async append(record: StateRecord): Promise<void> {
    this.records.push(record);
    this.appends += 1;
    if (this.crashAfter === this.appends) throw new Crash('killed after this write');
  }
}

function firstDeploys(store: Store): void {
  for (const s of SITES) {
    store.records.push({
      at: new Date(T0 - 10_000).toISOString(),
      approvalId: 'a',
      event: 'complete',
      key: `${s.tenantId}/first-deploy`,
      inputDigest: 'x',
    });
  }
}

function passAt(
  world: World,
  store: Store,
  now: number,
  sites: RolloutSite[] = SITES,
  release: TableRelease | null = RELEASE
): Promise<RolloutResult> {
  return runRolloutPass(
    { now, sites, settings: SETTINGS },
    {
      host: world,
      state: store,
      now: () => new Date(now).toISOString(),
      newestRelease: async () => release,
      writerProblem: async () => undefined,
    }
  );
}

describe('parseSiteStatus', () => {
  it('reads one health line and one running digest', () => {
    expect(parseSiteStatus(`health=healthy\nrunning=${F1}\n`)).toEqual({
      health: 'healthy',
      running: F1,
    });
  });

  it('treats a missing, repeated or unknown health line as not healthy', () => {
    expect(parseSiteStatus(`running=${F1}\n`).health).toBe('unknown');
    expect(parseSiteStatus(`health=healthy\nhealth=healthy\nrunning=${F1}\n`).health).toBe(
      'unknown'
    );
    expect(parseSiteStatus(`health=fine\nrunning=${F1}\n`).health).toBe('unknown');
  });

  it('reads running=unknown as no digest', () => {
    expect(parseSiteStatus('health=healthy\nrunning=unknown\n').running).toBeNull();
  });
});

describe('runRolloutPass: the rollout in the fake world', () => {
  it('moves site A, closes it healthy and moves site B on the next pass, then is idle', async () => {
    const world = new World();
    const store = new Store();
    firstDeploys(store);
    expect(await passAt(world, store, T0)).toMatchObject({ state: 'moving', moved: 1 });
    expect(await passAt(world, store, T0 + 10)).toMatchObject({ state: 'moving', moved: 1 });
    expect(world.deploys).toEqual(['site-a:new', 'site-b:new']);
    expect(await passAt(world, store, T0 + 20)).toMatchObject({ state: 'idle', moved: 0 });
    expect(world.running.get('site-b')).toBe(F1);
  });

  it('on a bad release: site A waits inside the limit, goes back once, and the release is refused', async () => {
    const world = new World();
    world.badRelease = true;
    const store = new Store();
    firstDeploys(store);
    await passAt(world, store, T0);
    expect(await passAt(world, store, T0 + 10)).toMatchObject({ state: 'moving', site: 'site-a' });
    const back = await passAt(world, store, T0 + 1000);
    expect(back).toMatchObject({ state: 'stopped', reason: 'release-refused', site: 'site-a' });
    expect(world.deploys).toEqual(['site-a:new', 'site-a:old']);
    const settled = await passAt(world, store, T0 + 1010);
    expect(settled).toMatchObject({ state: 'stopped', reason: 'release-refused' });
    expect(world.running.get('site-b')).toBe(F0);
    expect(world.deploys).not.toContain('site-b:new');
  });

  it('a site that cannot be read is skipped before any move, and the next site moves', async () => {
    const world = new World();
    world.silent.add('site-a');
    const store = new Store();
    firstDeploys(store);
    const result = await passAt(world, store, T0);
    expect(result.skipped).toEqual([{ slug: 'site-a', reason: 'sick-or-unknown' }]);
    expect(world.deploys).toEqual(['site-b:new']);
  });

  it('a held site is skipped and the others go on', async () => {
    const world = new World();
    const store = new Store();
    firstDeploys(store);
    const sites: RolloutSite[] = [{ ...SITES[0]!, status: 'held' }, SITES[1]!];
    const result = await passAt(world, store, T0, sites);
    expect(result.skipped).toEqual([{ slug: 'site-a', reason: 'held' }]);
    expect(world.deploys).toEqual(['site-b:new']);
  });

  it('an erased site is skipped and never stops the rollout', async () => {
    const world = new World();
    const store = new Store();
    firstDeploys(store);
    const sites: RolloutSite[] = [{ slug: 'gone', tenantId: '', status: 'erased' }, SITES[1]!];
    const result = await passAt(world, store, T0, sites);
    expect(result).toMatchObject({ state: 'moving', reason: null, moved: 1 });
    expect(result.skipped).toEqual([{ slug: 'gone', reason: 'erased' }]);
    expect(world.deploys).toEqual(['site-b:new']);
  });

  it('a deploy the host never takes is deployed again, twice, then the rollout stops for a person', async () => {
    const world = new World();
    world.keepOnDeploy = true;
    const store = new Store();
    firstDeploys(store);
    await passAt(world, store, T0);
    await passAt(world, store, T0 + 1);
    await passAt(world, store, T0 + 2);
    expect(world.deploys).toEqual(['site-a:new', 'site-a:new', 'site-a:new']);
    const stopped = await passAt(world, store, T0 + 3);
    expect(stopped).toMatchObject({ state: 'stopped', reason: 'deploy-failed', site: 'site-a' });
    expect(world.deploys).toHaveLength(3);
    expect(world.running.get('site-b')).toBe(F0);
  });

  it('the offline proof is fetched before the first write: a failed proof writes nothing', async () => {
    const world = new World();
    world.prepareFails = true;
    const store = new Store();
    firstDeploys(store);
    const result = await passAt(world, store, T0);
    expect(result.skipped).toEqual([{ slug: 'site-a', reason: 'proof-unavailable' }]);
    expect(store.records.filter((r) => r.event === 'image-move')).toEqual([]);
    expect(world.deploys).toEqual([]);
  });

  it('a state file that is shared stops the rollout before anything is read or written', async () => {
    const world = new World();
    const store = new Store();
    firstDeploys(store);
    const result = await runRolloutPass(
      { now: T0, sites: SITES, settings: SETTINGS },
      {
        host: world,
        state: store,
        now: () => new Date(T0).toISOString(),
        newestRelease: async () => RELEASE,
        writerProblem: async () => 'the state file is writable by group or others',
      }
    );
    expect(result).toMatchObject({ state: 'stopped', reason: 'state-file-shared' });
    expect(world.deploys).toEqual([]);
  });

  it('a record of unknown shape stops the rollout by name and runs nothing', async () => {
    const world = new World();
    const store = new Store();
    firstDeploys(store);
    store.records.push({
      at: new Date(T0).toISOString(),
      approvalId: 'a',
      event: 'image-move',
      imageMove: { slug: 'site-a', odd: true } as never,
    });
    const result = await passAt(world, store, T0 + 1);
    expect(result).toMatchObject({ state: 'stopped', reason: 'bad-move-record', site: 'site-a' });
    expect(world.deploys).toEqual([]);
  });
});

/**
 * Kills the controller after EVERY write of the step file, then starts it again on the same records
 * and host. After each restart the pass must give one row of the table, and the run must end on
 * the row the table names for the release: all sites on it, or site A back on its old digest and
 * the release refused.
 */
describe('a controller killed after every write of the step file', () => {
  for (const release of ['good', 'bad'] as const) {
    it(`ends on a row of the table on a ${release} release, for every write`, async () => {
      const writesInGoodRun = 6;
      for (let killAt = 1; killAt <= writesInGoodRun + 2; killAt += 1) {
        const world = new World();
        world.badRelease = release === 'bad';
        const store = new Store();
        firstDeploys(store);
        store.crashAfter = killAt;
        let now = T0;
        // The first run is killed at write `killAt`; a restart is a new run with the same records.
        let crashed = false;
        for (let i = 0; i < 4; i += 1) {
          try {
            await passAt(world, store, now);
          } catch (e) {
            if (!(e instanceof Crash)) throw e;
            crashed = true;
          }
          store.crashAfter = null;
          now += 1000;
        }
        // Restarted from here on, with no more kills: run to the end state.
        let last: RolloutResult = {
          state: 'idle',
          reason: null,
          site: null,
          moved: 0,
          skipped: [],
          release: null,
        };
        for (let i = 0; i < 8; i += 1) {
          last = await passAt(world, store, now);
          now += 1000;
        }
        if (killAt === 1) expect(crashed, 'the first write is a kill').toBe(true);
        const end = `kill after write ${String(killAt)} (${release}, crashed ${String(crashed)})`;
        if (release === 'good') {
          expect([world.running.get('site-a'), world.running.get('site-b')], end).toEqual([F1, F1]);
          expect(last.state, end).toBe('idle');
        } else {
          expect(world.running.get('site-a'), end).toBe(F0);
          expect(world.running.get('site-b'), end).toBe(F0);
          expect(last, end).toMatchObject({ state: 'stopped', reason: 'release-refused' });
        }
      }
    });
  }

  it('a restart in the middle of a going-back is never forward: the back is taken again until A runs F0', () => {
    // Pure check of the row: going-back open, runs to, nothing readable: back again, no new record.
    const open = { kind: 'back' as const, from: F0, to: F1, releasedAt: T0, at: T0, starts: 1 };
    const site: TableSite = {
      slug: 'site-a',
      status: 'ready',
      running: null,
      health: 'unknown',
      runningReleasedAt: 0,
      open,
      refused: [],
    };
    const d = decide({
      now: T0 + 1,
      release: RELEASE,
      sites: [site],
      settings: { enabled: true, goBackAfterMs: GO_BACK },
    });
    expect(d.action).toEqual({ kind: 'back', site: 'site-a', from: F1, digest: F0, record: false });
  });
});

describe('soleWriterProblem', () => {
  it('refuses another owner and any group or other write bit', () => {
    expect(soleWriterProblem({ uid: 990, mode: 0o600 }, 990)).toBeUndefined();
    expect(soleWriterProblem({ uid: 0, mode: 0o600 }, 990)).toContain('not owned');
    expect(soleWriterProblem({ uid: 990, mode: 0o620 }, 990)).toContain('writable');
  });
});
