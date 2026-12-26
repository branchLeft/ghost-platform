import { describe, expect, it } from 'vitest';
import type { StateRecord, StateStore } from '../../src/executePorts.js';
import type { TableRelease } from '../../src/nextMove.js';
import {
  OfflineProofOff,
  foldHistory,
  parseSiteStatus,
  releasesHeldBack,
  runRolloutPass,
  soleWriterProblem,
  type RolloutHost,
  type RolloutResult,
  type RolloutSite,
  type RolloutSettings,
} from '../../src/siteRollout.js';
import { decide, type TableSite } from '../../src/nextMove.js';
import type { BackupCheckPort } from '../../src/backupBeforeMove.js';

const F0 = `sha256:${'0'.repeat(64)}`;
const F1 = `sha256:${'1'.repeat(64)}`;
const OTHER = `sha256:${'d'.repeat(64)}`;
const T0 = Date.parse('2026-12-24T09:00:00Z');
const GO_BACK = 100;
const SETTINGS: RolloutSettings = { enabled: true, goBackAfterMs: GO_BACK };
const RELEASE: TableRelease = {
  digest: F1,
  version: '6.85.1',
  releasedAt: T0 - 5000,
  goesBackTo: [F0],
};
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
  /** The digests this release may be gone back to: the list the release record carries. */
  goesBackTo: string[] = [F0];
  keepOnDeploy = false;
  /** The go-back's image (F0) is sick after it is put back. */
  backSick = false;
  /** A deploy of F1 leaves another image running: the host did not take the one asked for. */
  runsOther = false;
  deployCount = 0;
  /** Kill the controller after this deploy call (its effect is applied, then it dies). */
  killAfterDeploy: number | null = null;
  killed = false;
  prepareFails = false;
  /** The host's offline proof is switched off: no move can be checked. */
  offlineOff = false;
  silent = new Set<string>();

  async status(slug: string): Promise<string> {
    if (this.silent.has(slug)) throw new Error('no answer');
    return `claimed-here=yes\nhealth=${this.health.get(slug) ?? 'none'}\nrunning=${this.running.get(slug) ?? 'unknown'}\n`;
  }

  /** The digests whose offline proof is not stored: the host cannot confirm them. */
  readonly missingProof = new Set<string>();

  async prepare(slug: string, digest: string): Promise<void> {
    this.prepares.push(`${slug}:${digest === F1 ? 'new' : 'old'}`);
    if (this.offlineOff) throw new OfflineProofOff();
    if (this.prepareFails || this.missingProof.has(digest)) {
      throw new Error('the offline proof was not confirmed');
    }
  }

  async deploy(slug: string, digest: string): Promise<void> {
    this.deploys.push(`${slug}:${digest === F1 ? 'new' : 'old'}`);
    this.deployCount += 1;
    if (this.keepOnDeploy) return;
    if (this.runsOther && digest === F1) {
      this.running.set(slug, OTHER);
    } else {
      this.running.set(slug, digest);
      const sick = (digest === F1 && this.badRelease) || (digest === F0 && this.backSick);
      this.health.set(slug, sick ? 'unhealthy' : 'healthy');
    }
    if (this.killAfterDeploy === this.deployCount) {
      this.killed = true;
      throw new Crash('killed after this deploy');
    }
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

/** The release key file's problem at the pass's start, or undefined when it is usable. */
let keysProblem: string | undefined;

const HOUR_MS = 60 * 60 * 1000;
/** A backup check that reports the same finish time for every site. */
const backupFinished = (at: number | undefined): BackupCheckPort => ({
  latestBackupAt: async () => (at === undefined ? undefined : new Date(at)),
});
/** The default: every site has a backup finished an hour before the pass. */
const freshBackup = (now: number) => ({ port: backupFinished(now - HOUR_MS), maxAgeMs: 24 * HOUR_MS });

function passAt(
  world: World,
  store: Store,
  now: number,
  sites: RolloutSite[] = SITES,
  release: TableRelease | null = RELEASE,
  backup: { port: BackupCheckPort | undefined; maxAgeMs: number } | null = freshBackup(now)
): Promise<RolloutResult> {
  return runRolloutPass(
    { now, sites, settings: SETTINGS },
    {
      host: world,
      state: store,
      now: () => new Date(now).toISOString(),
      newestRelease: async () =>
        release === null ? null : { ...release, goesBackTo: world.goesBackTo },
      writerProblem: async () => undefined,
      keysProblem: async () => keysProblem,
      backup: backup ?? undefined,
    }
  );
}

describe('the backup gate before a site move (workspace#6109)', () => {
  it('a move with no backup check configured is refused: nothing is written and nothing is deployed', async () => {
    const world = new World();
    const store = new Store();
    firstDeploys(store);
    const result = await passAt(world, store, T0, SITES, RELEASE, null);
    expect(result.skipped).toEqual([{ slug: 'site-a', reason: 'no-backup' }]);
    expect(store.records.filter((r) => r.event === 'image-move')).toEqual([]);
    expect(world.deploys).toEqual([]);
  });

  it('a move whose newest backup is older than the stated age is refused', async () => {
    const world = new World();
    const store = new Store();
    firstDeploys(store);
    const stale = { port: backupFinished(T0 - 25 * HOUR_MS), maxAgeMs: 24 * HOUR_MS };
    const result = await passAt(world, store, T0, SITES, RELEASE, stale);
    expect(result.skipped).toEqual([{ slug: 'site-a', reason: 'no-backup' }]);
    expect(store.records.filter((r) => r.event === 'image-move')).toEqual([]);
    expect(world.deploys).toEqual([]);
  });

  it('a move with a recent backup goes ahead, and the gate is read before its started record', async () => {
    const world = new World();
    const store = new Store();
    firstDeploys(store);
    const order: string[] = [];
    const port: BackupCheckPort = {
      latestBackupAt: async () => {
        order.push('backup-read');
        return new Date(T0 - HOUR_MS);
      },
    };
    const before = store.append.bind(store);
    store.append = async (record: StateRecord) => {
      if (record.event === 'image-move') order.push('record');
      return before(record);
    };
    await passAt(world, store, T0, SITES, RELEASE, { port, maxAgeMs: 24 * HOUR_MS });
    expect(world.deploys).toEqual(['site-a:new']);
    expect(order[0]).toBe('backup-read');
    expect(order).toContain('record');
  });
});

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

  it('a site being created or moved is skipped and the others go on', async () => {
    const world = new World();
    const store = new Store();
    firstDeploys(store);
    const sites: RolloutSite[] = [{ ...SITES[0]!, status: 'busy' }, SITES[1]!];
    const result = await passAt(world, store, T0, sites);
    expect(result.skipped).toEqual([{ slug: 'site-a', reason: 'busy' }]);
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

  it('a site whose digest is not on the list is not moved, and the rollout says waiting', async () => {
    const world = new World();
    world.goesBackTo = [];
    const store = new Store();
    firstDeploys(store);
    const result = await passAt(world, store, T0);
    expect(result).toMatchObject({ state: 'waiting', reason: 'no-way-back', moved: 0 });
    expect(result.skipped).toEqual([
      { slug: 'site-a', reason: 'no-way-back' },
      { slug: 'site-b', reason: 'no-way-back' },
    ]);
    expect(world.deploys).toEqual([]);
    expect(store.records.filter((r) => r.event === 'image-move')).toEqual([]);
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
        keysProblem: async () => undefined,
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
 * Kills the controller after EVERY write of the step file, and after EVERY deploy call, then starts
 * it again on the same records and host. Each kill point is tried in turn, from the first until a
 * run reaches no such point. The end state must be the row the table names for the scenario.
 */
const SCENARIOS: {
  name: string;
  setup: (w: World) => void;
  runsA: string;
  runsB: string;
  state: string;
  reason: string | null;
}[] = [
  { name: 'a good release', setup: () => {}, runsA: F1, runsB: F1, state: 'idle', reason: null },
  {
    name: 'a release with no list of digests it may go back to',
    setup: (w) => {
      w.goesBackTo = [];
    },
    runsA: F0,
    runsB: F0,
    state: 'waiting',
    reason: 'no-way-back',
  },
  {
    name: 'a bad release',
    setup: (w) => {
      w.badRelease = true;
    },
    runsA: F0,
    runsB: F0,
    state: 'stopped',
    reason: 'release-refused',
  },
  {
    name: 'a bad release whose go-back is sick',
    setup: (w) => {
      w.badRelease = true;
      w.backSick = true;
    },
    runsA: F0,
    runsB: F0,
    state: 'stopped',
    reason: 'sent-back-sick',
  },
  {
    name: 'a deploy that leaves another image',
    setup: (w) => {
      w.runsOther = true;
    },
    runsA: OTHER,
    runsB: F0,
    state: 'stopped',
    reason: 'unexpected-image',
  },
];

// The passes run 10 ms apart, the limit is 100 ms (the scenario's own scale): a move open past the
// limit is stopped move-too-long, so a move must be closed or sent back within the limit, as the rows say.
describe('a controller killed after every write of the step file, and after every deploy', () => {
  for (const sc of SCENARIOS) {
    for (const kind of ['write', 'deploy'] as const) {
      it(`ends on a row of the table on ${sc.name}, killed after each ${kind}`, async () => {
        for (let n = 1; n < 60; n += 1) {
          const world = new World();
          sc.setup(world);
          const store = new Store();
          firstDeploys(store);
          if (kind === 'write') store.crashAfter = n;
          else world.killAfterDeploy = n;
          let now = T0;
          for (let i = 0; i < 12; i += 1) {
            try {
              await passAt(world, store, now);
            } catch (e) {
              if (!(e instanceof Crash)) throw e;
            }
            store.crashAfter = null;
            now += 10;
          }
          world.killAfterDeploy = null;
          let last: RolloutResult | null = null;
          // Settle long enough for a clock started by the last stamp to run out (the limit is 100 ms).
          for (let i = 0; i < 40; i += 1) {
            last = await passAt(world, store, now);
            now += 10;
          }
          const hit = kind === 'write' ? store.appends >= n : world.killed;
          const end = `killed after ${kind} ${String(n)} (${sc.name})`;
          expect([world.running.get('site-a'), world.running.get('site-b')], end).toEqual([
            sc.runsA,
            sc.runsB,
          ]);
          expect(last, end).toMatchObject({ state: sc.state, reason: sc.reason });
          if (!hit) break;
        }
      });
    }
  }

  it('a restart in the middle of a going-back is never forward: the back is taken again until A runs F0', () => {
    const open = {
      kind: 'back' as const,
      from: F0,
      to: F1,
      releasedAt: T0,
      at: T0,
      deployedAt: T0,
      starts: 1,
    };
    const site: TableSite = {
      slug: 'site-a',
      status: 'ready',
      running: null,
      health: 'unknown',
      runningReleasedAt: null,
      open,
      refused: [],
    };
    const d = decide({
      heldBack: false,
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

describe('a site erased while its move is open, in the pass (change 3)', () => {
  it('writes the move as erased, and the other site moves on the same pass', async () => {
    const store = new Store();
    firstDeploys(store);
    store.records.push({
      at: new Date(T0 - 1000).toISOString(),
      approvalId: 'site-rollout',
      event: 'image-move',
      imageMove: {
        slug: 'site-a',
        from: F0,
        to: F1,
        releasedAt: RELEASE.releasedAt,
        result: 'started',
      },
    });
    const world = new World();
    const erasedA: RolloutSite[] = [{ ...SITES[0]!, status: 'erased' }, SITES[1]!];
    const result = await passAt(world, store, T0, erasedA);
    expect(result.state).not.toBe('stopped');
    expect(
      store.records.some((r) => r.imageMove?.slug === 'site-a' && r.imageMove.result === 'erased')
    ).toBe(true);
    expect(world.deploys).toEqual(['site-b:new']);
  });
});

describe('the release key file is checked at the pass start (change 5)', () => {
  it('a missing or empty key file stops the rollout as rollout-settings, before anything is read or moved', async () => {
    keysProblem = 'the trusted release keys file is not usable (unreadable)';
    try {
      const store = new Store();
      firstDeploys(store);
      const world = new World();
      const result = await passAt(world, store, T0);
      expect(result).toMatchObject({ state: 'stopped', reason: 'rollout-settings', moved: 0 });
      expect(world.deploys).toEqual([]);
      expect(world.prepares).toEqual([]);
      expect(store.appends).toBe(0);
    } finally {
      keysProblem = undefined;
    }
  });
});

describe('busy is read from the step file, not left unset (change 6)', () => {
  const step = (key: string, event: 'started' | 'complete'): StateRecord => ({
    at: new Date(T0 - 2000).toISOString(),
    approvalId: 'a',
    event,
    key,
    inputDigest: 'x',
  });

  it('a site with a started step that never ended is busy: skipped, and the next site moves', async () => {
    const store = new Store();
    firstDeploys(store);
    store.records.push(step('tenant-a/erase-media', 'started'));
    const world = new World();
    const result = await passAt(world, store, T0);
    expect(result.skipped).toContainEqual({ slug: 'site-a', reason: 'busy' });
    expect(world.deploys).toEqual(['site-b:new']);
  });

  it('a step that started and then completed does not make the site busy', async () => {
    const store = new Store();
    firstDeploys(store);
    store.records.push(step('tenant-a/erase-media', 'started'));
    store.records.push(step('tenant-a/erase-media', 'complete'));
    const world = new World();
    await passAt(world, store, T0);
    expect(world.deploys).toEqual(['site-a:new']);
  });
});

describe('the offline proof switched off on the host (change 7)', () => {
  it('a move that is due stops the pass as offline-proof-off, writes nothing and deploys nothing', async () => {
    const store = new Store();
    firstDeploys(store);
    const world = new World();
    world.offlineOff = true;
    const result = await passAt(world, store, T0);
    expect(result).toMatchObject({ state: 'stopped', reason: 'offline-proof-off', moved: 0 });
    expect(world.deploys).toEqual([]);
    expect(store.appends).toBe(0);
  });
});

/**
 * Review of 9e2744d9 (workspace#6140): the kills for the findings. Each is red before the fix.
 */
describe('review kills: a move needs a proof of its from, and an open move is read with no release', () => {
  it('a move is not opened when the image it comes from has no proof: from-unproven, nothing written, nothing deployed', async () => {
    const store = new Store();
    firstDeploys(store);
    const world = new World();
    world.missingProof.add(F0);
    const result = await passAt(world, store, T0);
    expect(result).toMatchObject({
      state: 'idle',
      moved: 0,
      skipped: [{ slug: 'site-a', reason: 'from-unproven' }],
    });
    expect(world.prepares).toEqual(['site-a:new', 'site-a:old']);
    expect(world.deploys).toEqual([]);
    expect(store.records.filter((r) => r.imageMove !== undefined)).toEqual([]);
  });

  it('a sick move is put back with no release readable: the going-back is written and the pass stops', async () => {
    const store = new Store();
    firstDeploys(store);
    const world = new World();
    world.badRelease = true;
    await passAt(world, store, T0);
    await passAt(world, store, T0 + 10);
    expect(world.running.get('site-a')).toBe(F1);
    const result = await passAt(world, store, T0 + 500, SITES, null);
    expect(result).toMatchObject({ state: 'stopped', reason: 'release-refused', site: 'site-a' });
    expect(world.running.get('site-a')).toBe(F0);
    expect(world.deploys.at(-1)).toBe('site-a:old');
    const again = await passAt(world, store, T0 + 510, SITES, null);
    expect(again.state).toBe('stopped');
  });

  it('a going-back whose proof is missing is stopped go-back-unavailable on every pass; its verdict is written once, nothing is deployed', async () => {
    const store = new Store();
    firstDeploys(store);
    const world = new World();
    world.badRelease = true;
    await passAt(world, store, T0);
    world.missingProof.add(F0);
    const before = world.deploys.length;
    for (const at of [T0 + 500, T0 + 510]) {
      const result = await passAt(world, store, at);
      expect(result).toMatchObject({
        state: 'stopped',
        reason: 'go-back-unavailable',
        site: 'site-a',
      });
    }
    expect(world.deploys.length).toBe(before);
    // The verdict is written once, before the proof was checked; the next passes write nothing more.
    expect(store.records.filter((r) => r.imageMove?.result === 'going-back')).toHaveLength(1);
  });

  it('a site taken off the list with a move to the release open holds it: no listed site is moved to it', async () => {
    const store = new Store();
    firstDeploys(store);
    const world = new World();
    await passAt(world, store, T0);
    expect(world.deploys).toEqual(['site-a:new']);
    const result = await passAt(world, store, T0 + 5, [SITES[1]!]);
    expect(result).toMatchObject({ state: 'stopped', reason: 'release-refused' });
    expect(world.deploys).toEqual(['site-a:new']);
  });

  it('a site taken off the list after its release went sick and was sent back holds the release for the listed sites', async () => {
    const store = new Store();
    firstDeploys(store);
    const world = new World();
    world.badRelease = true;
    await passAt(world, store, T0);
    await passAt(world, store, T0 + 500);
    await passAt(world, store, T0 + 510);
    expect(store.records.some((r) => r.imageMove?.result === 'sent-back')).toBe(true);
    const deploysBefore = world.deploys.length;
    const result = await passAt(world, store, T0 + 520, [SITES[1]!]);
    expect(result).toMatchObject({ state: 'stopped', reason: 'release-refused' });
    expect(world.deploys.length).toBe(deploysBefore);
  });
});

/** Review of 3814a4ce (workspace#6140): the reader's inputs, one kill per finding. */
describe('review kills: which release a going-back holds, erasure, a busy move, a redeploy', () => {
  /** Site A moves to F1 at T0, goes back from F1 at T0 + 500 (F1 is sick): the going-back is open. */
  async function goingBackFromF1(): Promise<{ store: Store; world: World }> {
    const store = new Store();
    firstDeploys(store);
    const world = new World();
    world.badRelease = true;
    await passAt(world, store, T0);
    await passAt(world, store, T0 + 500);
    expect(store.records.some((r) => r.imageMove?.result === 'going-back')).toBe(true);
    return { store, world };
  }

  it('a going-back holds its release when its site is taken off the list: no other site moves to it', async () => {
    const { store, world } = await goingBackFromF1();
    const deploysBefore = world.deploys.length;
    const result = await passAt(world, store, T0 + 510, [SITES[1]!]);
    expect(result).toMatchObject({ state: 'stopped', reason: 'release-refused' });
    expect(world.deploys.length).toBe(deploysBefore);
  });

  it('erasing a site in the middle of its going-back still holds its release: no other site moves to it', async () => {
    const { store, world } = await goingBackFromF1();
    const deploysBefore = world.deploys.length;
    const erased: RolloutSite[] = [{ ...SITES[0]!, status: 'erased' }, SITES[1]!];
    const result = await passAt(world, store, T0 + 510, erased);
    expect(store.records.some((r) => r.imageMove?.result === 'erased')).toBe(true);
    expect(result).toMatchObject({ state: 'stopped', reason: 'release-refused' });
    expect(world.deploys.length).toBe(deploysBefore);
  });

  it('a busy site with a move open longer than the limit is stopped move-too-long, and nothing is deployed on it', async () => {
    const store = new Store();
    firstDeploys(store);
    store.records.push({
      at: new Date(T0 - 1000).toISOString(),
      approvalId: 'site-rollout',
      event: 'image-move',
      imageMove: { slug: 'site-a', from: F0, to: F1, releasedAt: T0 - 5000, result: 'started' },
    } as StateRecord);
    store.records.push({
      at: new Date(T0 - 1000).toISOString(),
      approvalId: 'a',
      event: 'complete',
      key: 'tenant-a/erase-media',
    } as StateRecord);
    store.records.push({
      at: new Date(T0 - 900).toISOString(),
      approvalId: 'a',
      event: 'started',
      key: 'tenant-a/erase-media',
    } as StateRecord);
    const world = new World();
    const result = await passAt(world, store, T0 + 500);
    expect(result).toMatchObject({ state: 'stopped', reason: 'move-too-long', site: 'site-a' });
    expect(world.deploys).toEqual([]);
  });

  it('a move open on its from with no release readable is deployed again: no pass error', async () => {
    const store = new Store();
    firstDeploys(store);
    store.records.push({
      at: new Date(T0 - 10).toISOString(),
      approvalId: 'site-rollout',
      event: 'image-move',
      imageMove: { slug: 'site-a', from: F0, to: F1, releasedAt: T0 - 5000, result: 'started' },
    } as StateRecord);
    const world = new World();
    const result = await passAt(world, store, T0, SITES, null);
    expect(result.reason).not.toBe('pass-error');
    expect(world.deploys).toEqual(['site-a:new']);
    expect(result.state).toBe('moving');
  });
});

/**
 * The one derivation of the held release, from the history, for every kind of open move and closed
 * move, listed or not, erased or not. Each row is a fold of the records a real pass writes.
 */
describe('releasesHeldBack: one derivation of the held release, every kind', () => {
  const at = new Date(T0).toISOString();
  const rec = (result: string, from: string, to: string): StateRecord =>
    ({
      at,
      approvalId: 'site-rollout',
      event: 'image-move',
      imageMove: { slug: 'site-a', from, to, releasedAt: T0 - 5000, result },
    }) as unknown as StateRecord;
  // F0 is the first digest, F1 the release. A move F0 -> F1; a going-back F1 -> F0 (F1 is bad).
  const kinds: { kind: string; records: StateRecord[]; erasedAt: [string, string] }[] = [
    { kind: 'none', records: [], erasedAt: [F0, F1] },
    { kind: 'move open', records: [rec('started', F0, F1)], erasedAt: [F0, F1] },
    {
      kind: 'going-back open',
      records: [rec('started', F0, F1), rec('going-back', F1, F0)],
      erasedAt: [F1, F0],
    },
    {
      kind: 'sent-back',
      records: [rec('started', F0, F1), rec('going-back', F1, F0), rec('sent-back', F1, F0)],
      erasedAt: [F1, F0],
    },
    {
      kind: 'healthy',
      records: [rec('started', F0, F1), rec('healthy', F0, F1)],
      erasedAt: [F0, F1],
    },
    {
      kind: 'abandoned',
      records: [rec('started', F0, F1), rec('abandoned', F0, F1)],
      erasedAt: [F0, F1],
    },
  ];
  /**
   * Whether F1 is held. A going-back open, or a `sent-back`, is a verdict whatever the site is (listed
   * or not, erased or not). An open move holds F1 only on a site the list does not name, and only
   * while it is open: erasing it closes it. Nothing else holds it.
   */
  const expectHeld = (kind: string, listed: boolean, erased: boolean): boolean => {
    if (kind === 'going-back open' || kind === 'sent-back') return true;
    if (kind === 'move open') return !listed && !erased;
    return false;
  };
  for (const { kind, records, erasedAt } of kinds) {
    for (const listed of [true, false]) {
      for (const erased of [false, true]) {
        const holds = expectHeld(kind, listed, erased);
        const label = `${kind}, ${listed ? 'listed' : 'not listed'}, ${erased ? 'erased' : 'not erased'}`;
        it(`${label}: F1 is ${holds ? 'held back' : 'not held'}`, () => {
          const all = erased ? [...records, rec('erased', erasedAt[0], erasedAt[1])] : records;
          const fold = foldHistory(all, [SITES[0]!]);
          if (!fold.ok) throw new Error('the fold refused the records');
          const site = fold.sites.get('site-a');
          if (site === undefined) throw new Error('site A is not folded');
          expect(releasesHeldBack([{ listed, history: site }]).has(F1)).toBe(holds);
        });
      }
    }
  }

  it('a ready site on from whose proof is gone is stopped move-too-long once its move is past the limit, nothing deployed', async () => {
    const store = new Store();
    firstDeploys(store);
    store.records.push({
      at: new Date(T0 - 50).toISOString(),
      approvalId: 'site-rollout',
      event: 'image-move',
      imageMove: { slug: 'site-a', from: F0, to: F1, releasedAt: T0 - 5000, result: 'started' },
    } as StateRecord);
    const world = new World();
    world.missingProof.add(F0);
    const within = await passAt(world, store, T0);
    expect(within.state).toBe('moving');
    expect(world.deploys).toEqual([]);
    const past = await passAt(world, store, T0 + 100);
    expect(past).toMatchObject({ state: 'stopped', reason: 'move-too-long', site: 'site-a' });
    expect(world.deploys).toEqual([]);
  });

  it('a sick move whose going-back cannot be done still holds its release when its site is erased: no other site moves to it', async () => {
    const store = new Store();
    firstDeploys(store);
    const world = new World();
    world.badRelease = true;
    await passAt(world, store, T0);
    world.missingProof.add(F0);
    const back = await passAt(world, store, T0 + 500);
    expect(back).toMatchObject({ state: 'stopped', reason: 'go-back-unavailable', site: 'site-a' });
    const deploysBefore = world.deploys.length;
    const erased: RolloutSite[] = [{ ...SITES[0]!, status: 'erased' }, SITES[1]!];
    const result = await passAt(world, store, T0 + 510, erased);
    expect(result).toMatchObject({ state: 'stopped', reason: 'release-refused' });
    expect(world.deploys.length).toBe(deploysBefore);
  });
});
