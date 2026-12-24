import { describe, expect, it } from 'vitest';
import type { StateRecord, StateStore } from '../../src/executePorts.js';
import type { Release, NextMoveSettings } from '../../src/nextMove.js';
import {
  parseSiteStatus,
  runRolloutPass,
  soleWriterProblem,
  type RolloutHost,
  type RolloutSite,
} from '../../src/siteRollout.js';

const F0 = `sha256:${'0'.repeat(64)}`;
const F1 = `sha256:${'1'.repeat(64)}`;
const T0 = Date.parse('2026-12-24T09:00:00Z');
const WAIT = 100;
const MAX_AGE = 1000;
const SETTINGS: NextMoveSettings = { enabled: true, waitMs: WAIT, maxHealthAgeMs: MAX_AGE };
const RELEASE: Release = { digest: F1, version: '6.85.1', releasedAt: T0 - 5000 };
const SITES: RolloutSite[] = [
  { slug: 'site-a', tenantId: 'tenant-a', firstDigest: F0 },
  { slug: 'site-b', tenantId: 'tenant-b', firstDigest: F0 },
];

/** A fake host: each site runs one digest and reports one health; calls are recorded. */
class FakeHost implements RolloutHost {
  readonly running = new Map<string, string | null>();
  readonly health = new Map<string, string>();
  readonly calls: string[] = [];
  /** When set, deploy leaves the running digest alone (the host did not take the image). */
  keepOnDeploy = false;
  silent = false;
  constructor() {
    for (const s of SITES) {
      this.running.set(s.slug, F0);
      this.health.set(s.slug, 'healthy');
    }
  }
  async status(slug: string): Promise<string> {
    if (this.silent) throw new Error('no answer');
    const r = this.running.get(slug);
    const h = this.health.get(slug) ?? 'none';
    return `claimed-here=yes\nhealth=${h}\nrunning=${r ?? 'unknown'}\n`;
  }
  async deploy(slug: string, digest: string): Promise<void> {
    this.calls.push(`${slug}->${digest === F1 ? 'new' : 'old'}`);
    if (!this.keepOnDeploy) this.running.set(slug, digest);
  }
}

/** A state store that keeps records in memory, as the file store does across a restart. */
class MemoryStore implements StateStore {
  constructor(readonly records: StateRecord[] = []) {}
  async readAll(): Promise<readonly StateRecord[]> {
    return [...this.records];
  }
  async append(record: StateRecord): Promise<void> {
    this.records.push(record);
  }
}

function firstDeploy(): StateRecord[] {
  return SITES.map((s) => ({
    at: new Date(T0 - 10_000).toISOString(),
    approvalId: 'a',
    event: 'complete',
    key: `${s.tenantId}/first-deploy`,
    inputDigest: 'x',
  }));
}

function rig(host: FakeHost, store: MemoryStore, release: Release | null = RELEASE, sites = SITES) {
  let now = T0;
  const ports = {
    host,
    state: store,
    now: () => new Date(now).toISOString(),
    newestRelease: async () => release,
    writerProblem: async () => undefined,
  };
  return {
    setNow: (t: number) => {
      now = t;
    },
    pass: (t: number) => {
      now = t;
      return runRolloutPass({ now: t, sites, settings: SETTINGS }, ports);
    },
  };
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
    expect(parseSiteStatus('health=healthy\nhealth=healthy\n').health).toBe('unknown');
    expect(parseSiteStatus('health=none\n').health).toBe('unknown');
    expect(parseSiteStatus('health=starting\n').health).toBe('unknown');
  });
  it('reads running=unknown as no digest', () => {
    expect(parseSiteStatus('health=healthy\nrunning=unknown\n').running).toBeNull();
  });
});

describe('runRolloutPass', () => {
  it('does nothing and reads nothing when the switch is off or the list is empty', async () => {
    const host = new FakeHost();
    const store = new MemoryStore(firstDeploy());
    let reads = 0;
    const ports = {
      host,
      state: {
        readAll: async () => {
          reads += 1;
          return [];
        },
        append: async () => {},
      },
      now: () => new Date(T0).toISOString(),
      newestRelease: async () => RELEASE,
      writerProblem: async () => undefined,
    };
    await runRolloutPass(
      { now: T0, sites: SITES, settings: { ...SETTINGS, enabled: false } },
      ports
    );
    await runRolloutPass({ now: T0, sites: [], settings: SETTINGS }, ports);
    expect(reads).toBe(0);
    expect(host.calls).toEqual([]);
    expect(store.records.length).toBe(firstDeploy().length);
  });

  it('site B is not called until site A is healthy', async () => {
    const host = new FakeHost();
    const store = new MemoryStore(firstDeploy());
    const r = rig(host, store);
    expect((await r.pass(T0)).kind).toBe('moved'); // A to the new digest
    host.health.set('site-a', 'starting');
    expect((await r.pass(T0 + 200)).kind).toBe('wait');
    expect(host.calls).toEqual(['site-a->new']);
    host.health.set('site-a', 'healthy');
    expect(await r.pass(T0 + 300)).toEqual({ kind: 'moved', site: 'site-b', from: F0, digest: F1 });
    expect(host.calls).toEqual(['site-a->new', 'site-b->new']);
  });

  it('a bad A goes back to the old digest, is recorded refused, and B is never called', async () => {
    const host = new FakeHost();
    const store = new MemoryStore(firstDeploy());
    const r = rig(host, store);
    await r.pass(T0);
    host.health.set('site-a', 'unhealthy');
    expect(await r.pass(T0 + 200)).toEqual({
      kind: 'sent-back',
      site: 'site-a',
      from: F1,
      digest: F0,
    });
    expect(host.running.get('site-a')).toBe(F0);
    host.health.set('site-a', 'healthy');
    expect((await r.pass(T0 + 300)).kind).toBe('stop');
    expect(host.calls).toEqual(['site-a->new', 'site-a->old']);
    expect(store.records.at(-1)?.imageMove?.result).toBe('sent-back');
  });

  it('the host that puts the old digest back itself is recorded as a refusal', async () => {
    const host = new FakeHost();
    host.keepOnDeploy = true;
    const store = new MemoryStore(firstDeploy());
    const r = rig(host, store);
    await r.pass(T0);
    expect((await r.pass(T0 + 200)).kind).toBe('stop');
    expect(host.calls).toEqual(['site-a->new']);
    expect(store.records.at(-1)?.imageMove).toMatchObject({
      slug: 'site-a',
      from: F1,
      to: F0,
      result: 'sent-back',
    });
  });

  it('a controller restarted in the middle of a move goes on correctly', async () => {
    const host = new FakeHost();
    const store = new MemoryStore(firstDeploy());
    await rig(host, store).pass(T0);
    // A new controller reads the same records and the same host.
    const restarted = rig(host, new MemoryStore([...store.records]));
    // A is seen healthy on the new digest and recorded; the wait has passed, so B moves. A is not redeployed.
    expect(await restarted.pass(T0 + 200)).toEqual({
      kind: 'moved',
      site: 'site-b',
      from: F0,
      digest: F1,
    });
    expect(host.calls).toEqual(['site-a->new', 'site-b->new']);
  });

  it('a host that does not answer waits, then stops for a person; B is never called', async () => {
    const host = new FakeHost();
    host.silent = true;
    const store = new MemoryStore(firstDeploy());
    const r = rig(host, store);
    expect(await r.pass(T0)).toEqual({ kind: 'stop', reason: 'running-unknown', site: 'site-a' });
    expect(host.calls).toEqual([]);
  });

  it('a site that stops answering after a move waits, then stops at the limit', async () => {
    const host = new FakeHost();
    const store = new MemoryStore(firstDeploy());
    const r = rig(host, store);
    await r.pass(T0);
    host.silent = true;
    expect((await r.pass(T0 + 200)).kind).toBe('wait');
    expect(await r.pass(T0 + 200 + WAIT + MAX_AGE + 1)).toEqual({
      kind: 'stop',
      reason: 'running-unknown-limit',
      site: 'site-a',
    });
    expect(host.calls).toEqual(['site-a->new']);
  });

  it('with the state file lost, a site on a digest nobody recorded stops the rollout', async () => {
    const host = new FakeHost();
    host.running.set('site-a', F1);
    const r = rig(host, new MemoryStore([]));
    expect(await r.pass(T0)).toEqual({
      kind: 'stop',
      reason: 'unrecorded-running-digest',
      site: 'site-a',
    });
    expect(host.calls).toEqual([]);
  });

  it('a record of unknown shape stops the rollout by name', async () => {
    const host = new FakeHost();
    const bad = [
      {
        at: new Date(T0).toISOString(),
        approvalId: 'x',
        event: 'image-move',
        imageMove: { slug: 'site-a' },
      },
    ] as unknown as StateRecord[];
    const r = rig(host, new MemoryStore(bad));
    expect(await r.pass(T0)).toEqual({ kind: 'stop', reason: 'bad-move-record', site: 'site-a' });
    expect(host.calls).toEqual([]);
  });

  it('a shared state file stops before anything is read', async () => {
    const host = new FakeHost();
    const result = await runRolloutPass(
      { now: T0, sites: SITES, settings: SETTINGS },
      {
        host,
        state: new MemoryStore(firstDeploy()),
        now: () => new Date(T0).toISOString(),
        newestRelease: async () => RELEASE,
        writerProblem: async () => 'the state file is writable by group or others',
      }
    );
    expect(result).toEqual({ kind: 'stop', reason: 'state-file-shared', site: null });
  });
});

describe('soleWriterProblem', () => {
  it('refuses another owner and any group or other write bit', () => {
    expect(soleWriterProblem({ uid: 501, mode: 0o600 }, 501)).toBeUndefined();
    expect(soleWriterProblem({ uid: 502, mode: 0o600 }, 501)).toMatch(/not owned/);
    expect(soleWriterProblem({ uid: 501, mode: 0o620 }, 501)).toMatch(/group or others/);
  });
});
