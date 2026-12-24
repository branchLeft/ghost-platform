import { describe, expect, it } from 'vitest';
import type { StateRecord, StateStore } from '../../src/executePorts.js';
import type { RegisterEntry } from '../../src/ports.js';
import { RunConfigError } from '../../src/runConfig.js';
import { parseRolloutConfig, DEFAULT_WAIT_MS } from '../../src/rolloutConfig.js';
import {
  emptyCounts,
  resolveRolloutSites,
  runLoggedRolloutPass,
  sshRolloutHost,
  type ListableRegister,
  type RolloutTransport,
} from '../../src/rolloutWiring.js';
import { TENANT_IMAGE, DEPLOY_ACCOUNT } from '../../src/slotDeployHost.js';
import type { RolloutHost, RolloutPorts, RolloutSite } from '../../src/siteRollout.js';
import type { NextMoveSettings, Release } from '../../src/nextMove.js';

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

/**
 * The fake world: two sites, each running F0 and healthy. A deploy of F1 takes, and the site is
 * healthy after it unless `badRelease` is set, in which case F1 answers unhealthy. The status reply
 * is the host's own two lines. Every deploy is recorded, so a test can see which site was touched.
 */
class World implements RolloutHost {
  readonly running = new Map<string, string>(SITES.map((s) => [s.slug, F0]));
  readonly health = new Map<string, string>(SITES.map((s) => [s.slug, 'healthy']));
  readonly deploys: string[] = [];
  badRelease = false;

  async status(slug: string): Promise<string> {
    return `claimed-here=yes\nhealth=${this.health.get(slug) ?? 'none'}\nrunning=${this.running.get(slug) ?? 'unknown'}\n`;
  }

  async deploy(slug: string, digest: string): Promise<void> {
    this.deploys.push(`${slug}:${digest === F1 ? 'new' : 'old'}`);
    this.running.set(slug, digest);
    this.health.set(slug, this.badRelease && digest === F1 ? 'unhealthy' : 'healthy');
  }
}

/** A state store that keeps its records across calls, as the file store does across a restart. */
class Store implements StateStore {
  readonly records: StateRecord[] = [];
  async readAll(): Promise<readonly StateRecord[]> {
    return [...this.records];
  }
  async append(record: StateRecord): Promise<void> {
    this.records.push(record);
  }
}

/** One controller run's rollout pass at a given time, with its own log lines. */
function passAt(world: World, store: Store, now: number, release: Release | null = RELEASE) {
  const lines: string[] = [];
  const ports: RolloutPorts = {
    host: world,
    state: store,
    now: () => new Date(now).toISOString(),
    newestRelease: async () => release,
    writerProblem: async () => undefined,
  };
  return runLoggedRolloutPass({ now, sites: SITES, settings: SETTINGS }, ports, (l) =>
    lines.push(l)
  ).then((result) => ({ result, lines }));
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

const decisions = (lines: readonly string[]): unknown[] =>
  lines
    .filter((l) => l.startsWith('{"rollout":'))
    .map((l) => (JSON.parse(l) as { rollout: unknown }).rollout);

describe('the rollout in the fake world', () => {
  it('moves two sites in order on a good release, one wait between them', async () => {
    const world = new World();
    const store = new Store();
    firstDeploys(store);

    const first = await passAt(world, store, T0);
    expect(first.result).toMatchObject({ kind: 'moved', site: 'site-a', from: F0, digest: F1 });
    // The second site is not touched while the first one waits.
    const during = await passAt(world, store, T0 + 10);
    expect(during.result).toMatchObject({ kind: 'wait', site: 'site-a' });
    const waiting = await passAt(world, store, T0 + 20);
    expect(waiting.result).toMatchObject({ kind: 'wait', site: 'site-a' });
    expect(world.deploys).toEqual(['site-a:new']);

    const after = await passAt(world, store, T0 + WAIT + 30);
    expect(after.result).toMatchObject({ kind: 'moved', site: 'site-b', from: F0, digest: F1 });
    expect(world.deploys).toEqual(['site-a:new', 'site-b:new']);

    const done = await passAt(world, store, T0 + WAIT + 40);
    expect(done.result.kind).toBe('idle');
    expect(world.deploys).toEqual(['site-a:new', 'site-b:new']);
    expect(decisions(first.lines)).toContainEqual({
      decision: 'move',
      site: 'site-a',
      from: F0,
      to: F1,
      why: 'next-in-order',
    });
    expect(JSON.parse(done.lines.at(-1) as string)).toEqual({
      rollout_counts: { ...emptyCounts(), rollout_moves_total: 0 },
    });
  });

  it('on a bad release the first site goes back, the second is never touched, the gauge says stopped, and a restart moves nothing', async () => {
    const world = new World();
    world.badRelease = true;
    const store = new Store();
    firstDeploys(store);

    const moved = await passAt(world, store, T0);
    expect(moved.result).toMatchObject({ kind: 'moved', site: 'site-a' });

    const back = await passAt(world, store, T0 + 10);
    expect(back.result).toMatchObject({ kind: 'sent-back', site: 'site-a', from: F1, digest: F0 });
    expect(back.lines).toContain(
      JSON.stringify({
        rollout: {
          decision: 'send-back',
          site: 'site-a',
          from: F1,
          to: F0,
          why: 'unhealthy-after-move',
        },
      })
    );

    // The release is refused for site A from now on: the pass stops, and says so.
    const stopped = await passAt(world, store, T0 + 20);
    expect(stopped.result).toEqual({ kind: 'stop', reason: 'release-refused', site: null });
    expect(JSON.parse(stopped.lines.at(-1) as string)).toEqual({
      rollout_counts: {
        rollout_moves_total: 0,
        rollout_sent_back_total: 0,
        rollout_stopped_total: { 'release-refused': 1 },
        rollout_stopped: 1,
      },
    });

    // A restart: a new run, the same records, the same host. Nothing moves.
    const restarted = await passAt(world, store, T0 + 10_000);
    expect(restarted.result).toEqual({ kind: 'stop', reason: 'release-refused', site: null });
    expect(world.deploys).toEqual(['site-a:new', 'site-a:old']);
    expect(world.running.get('site-b')).toBe(F0);
  });

  it('does nothing and logs nothing it did not decide when the switch is off', async () => {
    const world = new World();
    const store = new Store();
    const lines: string[] = [];
    const off: NextMoveSettings = { ...SETTINGS, enabled: false };
    const result = await runLoggedRolloutPass(
      { now: T0, sites: SITES, settings: off },
      {
        host: world,
        state: store,
        now: () => new Date(T0).toISOString(),
        newestRelease: async () => RELEASE,
        writerProblem: async () => undefined,
      },
      (l) => lines.push(l)
    );
    expect(result.kind).toBe('idle');
    expect(world.deploys).toEqual([]);
    expect(store.records).toEqual([]);
  });
});

describe('resolveRolloutSites', () => {
  const entry = (slug: string, tenantId: string, imageDigest?: string): RegisterEntry =>
    ({
      tenantId,
      mediaFolder: 'm',
      stateFolder: 's',
      mediaBucket: 'b',
      appHostSlot: 'slot',
      hostnames: [],
      mail: { addresses: [] } as never,
      backups: [] as never,
      mediaMode: 'local' as never,
      slug,
      ...(imageDigest !== undefined && { imageDigest }),
    }) as RegisterEntry;
  const register = (entries: RegisterEntry[]): ListableRegister => ({
    read: async () => undefined,
    list: async () => entries,
  });

  it('keeps the configured order and takes the tenant and first digest from the register', async () => {
    const sites = await resolveRolloutSites(
      register([entry('site-b', 'tb', F0), entry('site-a', 'ta', F0)]),
      ['site-a', 'site-b']
    );
    expect(sites).toEqual([
      { slug: 'site-a', tenantId: 'ta', firstDigest: F0 },
      { slug: 'site-b', tenantId: 'tb', firstDigest: F0 },
    ]);
  });

  it('refuses to start, by slug only, for a slug the register does not know', async () => {
    const attempt = resolveRolloutSites(register([entry('site-a', 'ta', F0)]), [
      'site-a',
      'ghost-site',
    ]);
    await expect(attempt).rejects.toBeInstanceOf(RunConfigError);
    await expect(attempt).rejects.toThrow('ghost-site');
  });
});

describe('parseRolloutConfig', () => {
  it('is absent when the switch is absent or off', () => {
    const problems: string[] = [];
    expect(parseRolloutConfig({ enabled: false, sites: 'nope' }, problems)).toBeUndefined();
    expect(problems).toEqual([]);
  });

  it('reads an enabled switch with its sites, uid and default timings', () => {
    const problems: string[] = [];
    expect(
      parseRolloutConfig({ enabled: true, sites: ['site-a'], controllerUid: 990 }, problems)
    ).toEqual({
      sites: ['site-a'],
      controllerUid: 990,
      waitMs: DEFAULT_WAIT_MS,
      maxHealthAgeMs: 600000,
    });
    expect(problems).toEqual([]);
  });

  it('names each unusable setting by its key', () => {
    const problems: string[] = [];
    parseRolloutConfig({ enabled: true, sites: ['a', 'a'], controllerUid: -1 }, problems);
    expect(problems).toEqual([
      'rollout.sites names a site twice',
      'rollout.controllerUid is not a whole uid',
    ]);
  });
});

describe('sshRolloutHost', () => {
  it('sends the status verb for a slug and deploys the tenant image by digest with the slot key', async () => {
    const sent: string[] = [];
    const transport: RolloutTransport = {
      send: async (verb, slug) => {
        sent.push(`${verb} ${slug}`);
        return { code: 0, stdout: 'health=healthy\nrunning=' + F1 + '\n', stderr: '' };
      },
      deploy: async (keyFile, user, image) => {
        sent.push(`deploy ${keyFile} ${user} ${image}`);
        return 0;
      },
    };
    const host = sshRolloutHost(transport, { privateKeyPath: async (slot) => `/keys/${slot}` });
    expect(await host.status('site-a')).toContain('health=healthy');
    await host.deploy('site-a', F1);
    expect(sent).toEqual([
      'status site-a',
      `deploy /keys/site-a ${DEPLOY_ACCOUNT} ${TENANT_IMAGE}@${F1}`,
    ]);
  });
});
