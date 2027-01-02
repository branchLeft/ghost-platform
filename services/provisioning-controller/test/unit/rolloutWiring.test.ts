import { describe, expect, it } from 'vitest';
import type { StateRecord, StateStore } from '../../src/executePorts.js';
import type { RegisterEntry } from '../../src/ports.js';
import { parseRolloutConfig } from '../../src/rolloutConfig.js';
import {
  emptyCounts,
  resolveRolloutSites,
  runLoggedRolloutPass,
  runRolloutOnly,
  sshRolloutHost,
  stateLine,
  type ListableRegister,
  type RolloutTransport,
} from '../../src/rolloutWiring.js';
import { TENANT_IMAGE, DEPLOY_ACCOUNT } from '../../src/slotDeployHost.js';
import type {
  RolloutHost,
  RolloutPorts,
  RolloutSite,
  RolloutSettings,
} from '../../src/siteRollout.js';
import type { TableRelease } from '../../src/nextMove.js';
import type { RolloutResult } from '../../src/siteRollout.js';
import type { ProofObjectStore } from '../../src/offlineProof.js';

const F0 = `sha256:${'0'.repeat(64)}`;
const F1 = `sha256:${'1'.repeat(64)}`;
const T0 = Date.parse('2026-12-24T09:00:00Z');
const SETTINGS: RolloutSettings = { enabled: true, goBackAfterMs: 100 };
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

class World implements RolloutHost {
  readonly running = new Map<string, string>(SITES.map((s) => [s.slug, F0]));
  readonly deploys: string[] = [];
  async status(slug: string): Promise<string> {
    return `health=healthy\nrunning=${this.running.get(slug) ?? 'unknown'}\n`;
  }
  async prepare(): Promise<void> {}
  async deploy(slug: string, digest: string): Promise<void> {
    this.deploys.push(`${slug}:${digest === F1 ? 'new' : 'old'}`);
    this.running.set(slug, digest);
  }
}

class Store implements StateStore {
  readonly records: StateRecord[] = [];
  async readAll(): Promise<readonly StateRecord[]> {
    return [...this.records];
  }
  async append(record: StateRecord): Promise<void> {
    this.records.push(record);
  }
}

/** Every site has a backup finished an hour before the pass: the gate lets a move go ahead. */
const BACKUP_FRESH = {
  port: { latestBackupAt: async () => new Date(T0 - 60 * 60 * 1000) },
  maxAgeMs: 24 * 60 * 60 * 1000,
};

function passAt(world: World, store: Store, now: number, settings: RolloutSettings = SETTINGS) {
  const lines: string[] = [];
  const ports: RolloutPorts = {
    host: world,
    state: store,
    now: () => new Date(now).toISOString(),
    newestRelease: async () => RELEASE,
    writerProblem: async () => undefined,
    keysProblem: async () => undefined,
    backup: BACKUP_FRESH,
  };
  return runLoggedRolloutPass({ now, sites: SITES, settings }, ports, (l) => lines.push(l)).then(
    (result) => ({ result, lines })
  );
}

describe('the rollout in the fake world, through the logging wrapper', () => {
  it('prints the host line and the counts on each pass, and moves site A first', async () => {
    const world = new World();
    const store = new Store();
    for (const s of SITES) {
      store.records.push({
        at: new Date(T0 - 10_000).toISOString(),
        approvalId: 'a',
        event: 'complete',
        key: `${s.tenantId}/first-deploy`,
        inputDigest: 'x',
      });
    }
    const first = await passAt(world, store, T0);
    expect(world.deploys).toEqual(['site-a:new']);
    expect(first.lines[0]).toBe(
      `rollout state=moving reason=- moved=1 skipped=0 release=${F1_HEX12}`
    );
    expect(JSON.parse(first.lines[1] as string)).toEqual({
      rollout_counts: { ...emptyCounts(), rollout_moves_total: 1 },
    });
  });

  it('does nothing and prints nothing when the switch is off', async () => {
    const world = new World();
    const store = new Store();
    const lines: string[] = [];
    await runLoggedRolloutPass(
      { now: T0, sites: SITES, settings: { ...SETTINGS, enabled: false } },
      {
        host: world,
        state: store,
        now: () => new Date(T0).toISOString(),
        newestRelease: async () => RELEASE,
        writerProblem: async () => undefined,
        keysProblem: async () => undefined,
      },
      (l) => lines.push(l)
    );
    expect(lines).toEqual([]);
    expect(world.deploys).toEqual([]);
    expect(store.records).toEqual([]);
  });
});

/**
 * The host's own pattern, copied from `ROLLOUT_LINE` in
 * ansible/roles/provisioning_controller_host/files/provisioning_controller_pass.py (branchLeft/shared-infra,
 * worktree si-6140-pass-timer). Every line the controller prints must fullmatch it.
 */
const HOST_LINE =
  /rollout state=(idle|moving|stopped|waiting) reason=([a-z-]+|-) moved=[0-9]+ skipped=[0-9]+ release=([0-9a-f]{12}|-)/;
const F1_HEX12 = F1.slice('sha256:'.length, 'sha256:'.length + 12);

describe('stateLine', () => {
  it('matches the host pattern in each state, with and without a release', () => {
    const cases: RolloutResult[] = [
      { state: 'idle', reason: null, site: null, moved: 0, skipped: [], release: null },
      { state: 'idle', reason: null, site: null, moved: 0, skipped: [], release: F1 },
      { state: 'moving', reason: null, site: 'a', moved: 1, skipped: [], release: F1 },
      { state: 'waiting', reason: 'no-way-back', site: null, moved: 0, skipped: [], release: F1 },
      {
        state: 'stopped',
        reason: 'rollout-settings',
        site: null,
        moved: 0,
        skipped: [],
        release: null,
      },
      {
        state: 'stopped',
        reason: 'release-refused',
        site: 'a',
        moved: 0,
        skipped: [],
        release: F1,
      },
    ];
    for (const result of cases) {
      const line = stateLine(result);
      expect(line, line).toMatch(new RegExp(`^${HOST_LINE.source}$`));
    }
    expect(stateLine(cases[1]!)).toMatch(/ release=111111111111$/);
    expect(stateLine(cases[0]!)).toMatch(/ release=-$/);
  });

  it('prints the four words and the release in the form the host reads', () => {
    expect(
      stateLine({
        state: 'stopped',
        reason: 'deploy-failed',
        site: 'a',
        moved: 0,
        skipped: [{ slug: 'b', reason: 'held' }],
        release: F1,
      })
    ).toBe(`rollout state=stopped reason=deploy-failed moved=0 skipped=1 release=${F1_HEX12}`);
    expect(
      stateLine({ state: 'idle', reason: null, site: null, moved: 0, skipped: [], release: null })
    ).toBe('rollout state=idle reason=- moved=0 skipped=0 release=-');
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
  const register = (entries: RegisterEntry[], paid: string[] = []): ListableRegister => ({
    read: async () => undefined,
    list: async () => entries,
    paidSlugs: async () => paid,
  });

  it('keeps the configured order and takes the tenant and first digest from the register', async () => {
    const sites = await resolveRolloutSites(
      register([entry('site-b', 'tb', F0), entry('site-a', 'ta', F0)]),
      ['site-a', 'site-b']
    );
    expect(sites).toEqual([
      { slug: 'site-a', tenantId: 'ta', status: 'ready', firstDigest: F0 },
      { slug: 'site-b', tenantId: 'tb', status: 'ready', firstDigest: F0 },
    ]);
  });

  it('with no sites listed, moves every paid tenant in register order, less the hold list', async () => {
    const sites = await resolveRolloutSites(
      register(
        [entry('site-c', 'tc', F0), entry('site-a', 'ta', F0), entry('site-b', 'tb', F0)],
        ['site-c', 'site-a', 'site-b']
      ),
      undefined,
      ['site-b']
    );
    expect(sites).toEqual([
      { slug: 'site-c', tenantId: 'tc', status: 'ready', firstDigest: F0 },
      { slug: 'site-a', tenantId: 'ta', status: 'ready', firstDigest: F0 },
    ]);
  });

  it('a held site is left off even when it is listed explicitly', async () => {
    const sites = await resolveRolloutSites(
      register([entry('site-a', 'ta', F0), entry('site-b', 'tb', F0)]),
      ['site-a', 'site-b'],
      ['site-a']
    );
    expect(sites).toEqual([{ slug: 'site-b', tenantId: 'tb', status: 'ready', firstDigest: F0 }]);
  });

  it('refuses a hold that matches no site the register lists, so nothing moves', async () => {
    const known = register([entry('site-a', 'ta', F0), entry('site-b', 'tb', F0)], ['site-b']);
    for (const typo of ['sit-b', 'Site-B']) {
      await expect(resolveRolloutSites(known, undefined, [typo])).rejects.toThrow(
        'a held site matches no site'
      );
      await expect(resolveRolloutSites(known, ['site-b'], [typo])).rejects.toThrow(
        'a held site matches no site'
      );
    }
  });

  it('leaves a paid tenant with no image digest out, names it, and the others still move', async () => {
    const left: string[] = [];
    const sites = await resolveRolloutSites(
      register([entry('site-new', 'tn'), entry('site-a', 'tenant-a', F0)], ['site-new', 'site-a']),
      undefined,
      [],
      (slug) => left.push(slug)
    );
    expect(left).toEqual(['site-new']);
    const world = new World();
    const lines: string[] = [];
    const result = await runLoggedRolloutPass(
      { now: T0, sites, settings: SETTINGS, leftOut: left },
      {
        host: world,
        state: new Store(),
        now: () => new Date(T0).toISOString(),
        newestRelease: async () => RELEASE,
        writerProblem: async () => undefined,
        keysProblem: async () => undefined,
      },
      (l) => lines.push(l)
    );
    expect(world.deploys).toEqual(['site-a:new']);
    expect(result.skipped).toEqual([{ slug: 'site-new', reason: 'no-first-digest' }]);
    expect(lines[0]).toContain('state=moving reason=- moved=1 skipped=1 ');
    expect(lines.join('')).not.toContain('site-new');

    const alone: string[] = [];
    await runRolloutOnly(
      { now: T0, sites: [], settings: SETTINGS, leftOut: left },
      {
        host: world,
        state: new Store(),
        now: () => new Date(T0).toISOString(),
        newestRelease: async () => RELEASE,
        writerProblem: async () => undefined,
        keysProblem: async () => undefined,
      },
      (l) => alone.push(l)
    );
    expect(alone).toEqual(['rollout state=idle reason=- moved=0 skipped=1 release=-']);
  });

  it('marks a slug the register does not list as erased: it never refuses to start', async () => {
    const sites = await resolveRolloutSites(register([entry('site-a', 'ta', F0)]), [
      'site-a',
      'ghost-site',
    ]);
    expect(sites[1]).toEqual({ slug: 'ghost-site', tenantId: '', status: 'erased' });
  });
});

describe('parseRolloutConfig', () => {
  it('is absent when the switch is absent or off', () => {
    const problems: string[] = [];
    expect(parseRolloutConfig({ enabled: false, sites: 'nope' }, problems)).toBeUndefined();
    expect(problems).toEqual([]);
  });

  it('reads an enabled switch with its sites and uid', () => {
    const problems: string[] = [];
    expect(
      parseRolloutConfig({ enabled: true, sites: ['site-a'], controllerUid: 990 }, problems)
    ).toEqual({ sites: ['site-a'], controllerUid: 990 });
    expect(problems).toEqual([]);
  });

  it('reads a hold list with no sites as all paid sites, less the held ones', () => {
    const problems: string[] = [];
    expect(
      parseRolloutConfig({ enabled: true, holdSites: ['site-b'], controllerUid: 990 }, problems)
    ).toEqual({ holdSites: ['site-b'], controllerUid: 990 });
    expect(problems).toEqual([]);
  });

  it('refuses a hold that is not a site slug', () => {
    for (const held of ['Site-B', 'site.b', 'site_b', 'site-b-', 'a'.repeat(27)]) {
      const problems: string[] = [];
      expect(
        parseRolloutConfig({ enabled: true, holdSites: [held], controllerUid: 990 }, problems),
        held
      ).toBeUndefined();
      expect(problems).toEqual(['rollout.holdSites is not a list of site slugs']);
    }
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
  const emptyProofs: ProofObjectStore = {
    list: async () => [],
    size: async () => 0,
    get: async () => Buffer.alloc(0),
  };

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
      prefetchWithProof: async () => {
        sent.push('prefetch');
        return { code: 0, stdout: '', stderr: '' };
      },
    };
    const host = sshRolloutHost(
      transport,
      { privateKeyPath: async (slot) => `/keys/${slot}` },
      emptyProofs,
      true
    );
    expect(await host.status('site-a')).toContain('health=healthy');
    await host.deploy('site-a', F1);
    expect(sent).toEqual([
      'status site-a',
      `deploy /keys/site-a ${DEPLOY_ACCOUNT} ${TENANT_IMAGE}@${F1}`,
    ]);
  });

  it('refuses to prepare a digest whose offline proof is missing, and asks the host nothing', async () => {
    const sent: string[] = [];
    const transport: RolloutTransport = {
      send: async () => ({ code: 0, stdout: '', stderr: '' }),
      deploy: async () => 0,
      prefetchWithProof: async () => {
        sent.push('prefetch');
        return { code: 0, stdout: 'prefetch=done\n', stderr: '' };
      },
    };
    const host = sshRolloutHost(transport, { privateKeyPath: async () => '/k' }, emptyProofs, true);
    await expect(host.prepare('site-a', F1)).rejects.toThrow();
    expect(sent).toEqual([]);
  });
  it('with the offline proof switched off on the host, prepare stops with offline-proof-off and asks the host nothing (change 7)', async () => {
    const sent: string[] = [];
    const transport: RolloutTransport = {
      send: async () => ({ code: 0, stdout: '', stderr: '' }),
      deploy: async () => 0,
      prefetchWithProof: async () => {
        sent.push('prefetch');
        return {
          code: 0,
          stdout: 'prefetch=done\nattestation=pass digest=' + F1 + '\n',
          stderr: '',
        };
      },
    };
    const host = sshRolloutHost(
      transport,
      { privateKeyPath: async () => '/k' },
      emptyProofs,
      false
    );
    await expect(host.prepare('site-a', F1)).rejects.toMatchObject({ reason: 'offline-proof-off' });
    expect(sent).toEqual([]);
  });
});

describe('runRolloutOnly: the pass alone, one line on stderr', () => {
  function onlyPass(world: World, store: Store, newest: () => Promise<TableRelease | null>) {
    const lines: string[] = [];
    const ports: RolloutPorts = {
      host: world,
      state: store,
      now: () => new Date(T0).toISOString(),
      newestRelease: newest,
      writerProblem: async () => undefined,
      keysProblem: async () => undefined,
      backup: BACKUP_FRESH,
    };
    return runRolloutOnly({ now: T0, sites: SITES, settings: SETTINGS }, ports, (l) =>
      lines.push(l)
    ).then((result) => ({ result, lines }));
  }

  it('prints exactly the state line and no counts, and moves site A', async () => {
    const { result, lines } = await onlyPass(new World(), new Store(), async () => RELEASE);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe(stateLine(result));
    expect(lines[0]?.startsWith('rollout state=moving reason=- moved=1')).toBe(true);
  });

  it('prints one stopped line when the pass throws, with its word', async () => {
    const { result, lines } = await onlyPass(new World(), new Store(), async () => {
      throw new Error('boom');
    });
    expect(result.state).toBe('stopped');
    expect(lines).toEqual([stateLine(result)]);
    expect(lines[0]).toContain('rollout state=stopped reason=pass-error');
  });
});
