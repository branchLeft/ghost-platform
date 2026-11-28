import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HOLD_RECORD_DIR,
  createHoldSink,
  fetchTransport,
  holdKey,
  holdMarker,
  opaqueTenantRef,
  renderGauge,
  type HoldSinkConfig,
} from '../../src/holdSink.js';
import { runRelease } from '../../src/ringController.js';
import {
  DETAIL,
  HELD_DIGEST,
  INSTALLATION_ID,
  LABELS,
  OTHER_DIGEST,
  TENANT_ID,
  heldFixture,
  makeRig,
  makeTracker,
  type Behaviour,
} from './helpers/fakeTracker.js';
import { CLEAN_ENV, bakeConfig, makeFleet } from './helpers/fakeFleet.js';

const SECRETS = [
  TENANT_ID,
  DETAIL,
  'installation-token-value',
  'ECONNREFUSED',
  'secret-host-detail',
];

function setup(behaviour: Behaviour = {}, overrides: Partial<HoldSinkConfig> = {}) {
  const rig = makeRig();
  const tracker = makeTracker(behaviour, rig.publicKeyPem);
  const reports: string[] = [];
  const sink = createHoldSink(
    rig.config({ transport: tracker.transport, report: (line) => reports.push(line), ...overrides })
  );
  const recordDir = join(rig.stateDir, HOLD_RECORD_DIR);
  const recordFiles = (): string[] => (existsSync(recordDir) ? readdirSync(recordDir) : []);
  const readRecords = (): Record<string, unknown>[] =>
    recordFiles().map(
      (name) => JSON.parse(readFileSync(join(recordDir, name), 'utf8')) as Record<string, unknown>
    );
  return { rig, tracker, reports, sink, recordDir, recordFiles, readRecords };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

type FetchInit = NonNullable<Parameters<typeof fetch>[1]>;

describe('the record comes first', () => {
  it('is durable on disk before the first request leaves', async () => {
    let seenAtFirstRequest: string[] | undefined;
    const ctx = setup({
      onRequest: () => {
        seenAtFirstRequest ??= existsSync(join(ctx.rig.stateDir, HOLD_RECORD_DIR))
          ? readdirSync(join(ctx.rig.stateDir, HOLD_RECORD_DIR))
          : [];
      },
    });
    await ctx.sink.hold(heldFixture());
    expect(seenAtFirstRequest).toEqual([`${holdKey(heldFixture())}.json`]);
  });

  it('keeps the hold, unfiled, when the network is down, and still resolves', async () => {
    const ctx = setup({ down: true });
    await expect(ctx.sink.hold(heldFixture())).resolves.toBeUndefined();
    const [record] = ctx.readRecords();
    expect(record).toMatchObject({ reason: 'unhealthy', at: 'entry', digest: HELD_DIGEST });
    expect(record).not.toHaveProperty('filed');
    expect(ctx.tracker.issues).toHaveLength(0);
  });

  it('says in the gauge that the hold is open and unfiled', async () => {
    const ctx = setup({ down: true }, { now: () => 1_700_000_000_000 });
    await ctx.sink.hold(heldFixture());
    const gauge = readFileSync(ctx.rig.gaugeFile, 'utf8');
    expect(gauge).toContain('ring_controller_hold_open{reason="unhealthy",ring="entry"} 1');
    expect(gauge).toContain(
      'ring_controller_hold_unfiled_since_seconds{reason="unhealthy",ring="entry"} 1700000000'
    );
    for (const secret of SECRETS) expect(gauge).not.toContain(secret);
  });

  it('stops the release and starts no bump when the network is down', async () => {
    const ctx = setup({ down: true });
    const fleet = makeFleet({ hold: ctx.sink.hold });
    const outcome = await runRelease(
      { digest: HELD_DIGEST, version: '5.96.0', route: 'consent' },
      fleet.deps,
      bakeConfig(),
      CLEAN_ENV
    );
    expect(outcome).toMatchObject({ status: 'held', reason: 'consent-required', at: 'preflight' });
    expect(fleet.calls.newBump).toBe(0);
    expect(fleet.calls.runGates).toBe(0);
    expect(ctx.readRecords()).toHaveLength(1);
  });

  it('rejects the release when the record cannot be written, and sends nothing', async () => {
    if (process.getuid?.() === 0) return; // root ignores directory modes
    const ctx = setup();
    mkdirSync(ctx.recordDir, { recursive: true });
    chmodSync(ctx.recordDir, 0o500);
    try {
      const fleet = makeFleet({ hold: ctx.sink.hold });
      await expect(
        runRelease(
          { digest: HELD_DIGEST, version: '5.96.0', route: 'consent' },
          fleet.deps,
          bakeConfig(),
          CLEAN_ENV
        )
      ).rejects.toThrow();
      expect(ctx.tracker.requests).toHaveLength(0);
      expect(fleet.calls.newBump).toBe(0);
    } finally {
      chmodSync(ctx.recordDir, 0o700);
    }
  });

  it('rejects, with the record kept and nothing sent, when the gauge cannot be written', async () => {
    const rig = makeRig();
    const tracker = makeTracker({}, rig.publicKeyPem);
    const sink = createHoldSink(
      rig.config({
        transport: tracker.transport,
        gaugeFile: join(rig.dir, 'no-such-directory', 'holds.prom'),
      })
    );
    await expect(sink.hold(heldFixture())).rejects.toThrow();
    expect(readdirSync(join(rig.stateDir, HOLD_RECORD_DIR))).toHaveLength(1);
    expect(tracker.requests).toHaveLength(0);
  });

  it('refuses a hold it cannot describe, writing and sending nothing', async () => {
    const bad = [
      heldFixture({ reason: 'made-up' as never }),
      heldFixture({ at: 'nowhere' as never }),
      heldFixture({ digest: 'sha256:short' }),
      heldFixture({ version: '5.96.0 && curl evil' }),
      heldFixture({ tenantId: '' }),
    ];
    for (const held of bad) {
      const ctx = setup();
      await expect(ctx.sink.hold(held)).rejects.toThrow();
      expect(ctx.recordFiles()).toHaveLength(0);
      expect(ctx.tracker.requests).toHaveLength(0);
    }
  });
});

describe('the filed item', () => {
  it('carries reason, ring, digest, version and an opaque tenant reference, and nothing else', async () => {
    const ctx = setup();
    await ctx.sink.hold(heldFixture());
    expect(ctx.tracker.issues).toHaveLength(1);
    const [issue] = ctx.tracker.issues;
    expect(issue?.labels).toEqual([...LABELS]);
    const text = `${issue?.title}\n${issue?.body}`;
    expect(text).toContain('unhealthy');
    expect(text).toContain('entry');
    expect(text).toContain(HELD_DIGEST);
    expect(text).toContain('5.96.0');
    expect(text).toContain(opaqueTenantRef(TENANT_ID));
    expect(text).toContain(holdMarker(holdKey(heldFixture())));
    for (const secret of SECRETS) expect(text).not.toContain(secret);
    expect(JSON.stringify(ctx.tracker.requests)).not.toContain(TENANT_ID);
    expect(JSON.stringify(ctx.tracker.requests)).not.toContain(DETAIL);
  });

  it('never writes the tenant id into the on-host record; the detail stays on the host only', async () => {
    const ctx = setup();
    await ctx.sink.hold(heldFixture());
    const text = readFileSync(join(ctx.recordDir, ctx.recordFiles()[0] as string), 'utf8');
    expect(text).not.toContain(TENANT_ID);
    expect(text).toContain(DETAIL);
    expect(text).toContain(opaqueTenantRef(TENANT_ID));
  });

  it('files a hold with no tenant and no detail', async () => {
    const ctx = setup();
    const { tenantId: _tenantId, detail: _detail, ...bare } = heldFixture();
    await ctx.sink.hold(bare);
    expect(ctx.tracker.issues[0]?.body).not.toContain('Tenant reference');
  });

  it('mints a token the app key signs, scoped to one repository and to issues', async () => {
    const ctx = setup();
    await ctx.sink.hold(heldFixture());
    const mint = ctx.tracker.requests[0];
    expect(mint?.url).toBe(
      `https://api.github.com/app/installations/${INSTALLATION_ID}/access_tokens`
    );
    expect(JSON.parse(mint?.body ?? '{}')).toEqual({
      repositories: ['tracker'],
      permissions: { issues: 'write' },
    });
    expect(ctx.tracker.tokenRequests()).toBe(1);
  });

  it('files nothing and sends nothing when the key file is not a usable key', async () => {
    const ctx = setup();
    writeFileSync(ctx.rig.keyFile, 'not a key');
    await ctx.sink.hold(heldFixture());
    expect(ctx.tracker.requests).toHaveLength(0);
    expect(ctx.reports.join('\n')).toContain('the app key could not be read or used');
  });
});

describe('idempotence', () => {
  it('files nothing and sends nothing for a second identical hold', async () => {
    const ctx = setup();
    await ctx.sink.hold(heldFixture());
    const sent = ctx.tracker.requests.length;
    await ctx.sink.hold(heldFixture({ tenantId: 'another-tenant' }));
    expect(ctx.tracker.issues).toHaveLength(1);
    expect(ctx.tracker.requests).toHaveLength(sent);
  });

  it('files nothing after a restart', async () => {
    const ctx = setup();
    await ctx.sink.hold(heldFixture());
    const restarted = createHoldSink(ctx.rig.config({ transport: ctx.tracker.transport }));
    const sent = ctx.tracker.requests.length;
    await restarted.hold(heldFixture());
    expect(ctx.tracker.issues).toHaveLength(1);
    expect(ctx.tracker.requests).toHaveLength(sent);
  });

  it('finds an item an earlier run filed before its record was marked, and files no second', async () => {
    const ctx = setup({ down: false });
    ctx.tracker.seed({
      title: 'earlier',
      body: `text\n${holdMarker(holdKey(heldFixture()))}`,
      labels: [...LABELS],
    });
    await ctx.sink.hold(heldFixture());
    expect(ctx.tracker.issues).toHaveLength(1);
    expect(ctx.readRecords()[0]).toMatchObject({ filed: { number: 1000 } });
  });

  it('files a separate item for another reason, another ring or another digest', async () => {
    const ctx = setup();
    await ctx.sink.hold(heldFixture());
    await ctx.sink.hold(heldFixture({ reason: 'reported-error' }));
    await ctx.sink.hold(heldFixture({ at: 'professional' }));
    await ctx.sink.hold(heldFixture({ digest: OTHER_DIGEST }));
    expect(ctx.tracker.issues).toHaveLength(4);
  });

  it('reads past the first page of items before it decides there is none', async () => {
    const ctx = setup();
    for (let index = 0; index < 100; index += 1) {
      ctx.tracker.seed({ title: `other ${index}`, body: 'unrelated', labels: [...LABELS] });
    }
    ctx.tracker.seed({
      title: 'ours',
      body: holdMarker(holdKey(heldFixture())),
      labels: [...LABELS],
    });
    await ctx.sink.hold(heldFixture());
    expect(ctx.tracker.issues).toHaveLength(101);
  });

  it('files nothing when the labelled items are too many to read through', async () => {
    const ctx = setup();
    for (let index = 0; index < 1000; index += 1) {
      ctx.tracker.seed({ title: `other ${index}`, body: 'unrelated', labels: [...LABELS] });
    }
    await ctx.sink.hold(heldFixture());
    expect(ctx.tracker.issues).toHaveLength(1000);
    expect(ctx.readRecords()[0]).not.toHaveProperty('filed');
    expect(ctx.reports.join('\n')).toContain('so none was created');
  });

  it('ignores a pull request that happens to carry the marker', async () => {
    const ctx = setup();
    ctx.tracker.seed({
      title: 'a pull request',
      body: holdMarker(holdKey(heldFixture())),
      labels: [...LABELS],
      pull_request: {},
    });
    await ctx.sink.hold(heldFixture());
    expect(ctx.tracker.issues).toHaveLength(2);
  });
});

describe('what the item search reads', () => {
  it('finds a closed item carrying the marker, and files no second', async () => {
    const ctx = setup();
    ctx.tracker.seed({
      title: 'closed earlier',
      body: holdMarker(holdKey(heldFixture())),
      labels: [...LABELS],
      state: 'closed',
    });
    await ctx.sink.hold(heldFixture());
    expect(ctx.tracker.issues).toHaveLength(1);
    expect(ctx.readRecords()[0]).toMatchObject({ filed: { number: 1000 } });
  });

  it('files nothing when the list answers 200 with something that is not a list', async () => {
    const ctx = setup({ listBody: { message: 'rate limited' } });
    await ctx.sink.hold(heldFixture());
    expect(ctx.tracker.issues).toHaveLength(0);
    expect(ctx.readRecords()[0]).not.toHaveProperty('filed');
    expect(ctx.reports.join('\n')).toContain('the item list was not a list');
  });

  it('keeps no more than 2000 characters of detail on the host', async () => {
    const ctx = setup();
    await ctx.sink.hold(heldFixture({ detail: 'x'.repeat(5000) }));
    expect((ctx.readRecords()[0]?.detail as string).length).toBe(2000);
  });
});

describe('a filing that fails', () => {
  it('keeps the record unfiled, reports fixed text only, and the next hold files it once', async () => {
    const ctx = setup({ down: true });
    await ctx.sink.hold(heldFixture());
    const line = ctx.reports.join('\n');
    expect(line).toContain('hold recorded, tracker item not filed yet');
    for (const secret of SECRETS) expect(line).not.toContain(secret);

    const healed = makeTracker({}, ctx.rig.publicKeyPem);
    const next = createHoldSink(ctx.rig.config({ transport: healed.transport }));
    await next.hold(heldFixture());
    await next.hold(heldFixture());
    expect(healed.issues).toHaveLength(1);
    expect(ctx.readRecords()[0]).toMatchObject({ filed: { number: 1000 } });
  });

  it.each([
    ['token', 403],
    ['list', 500],
    ['create', 422],
  ] as const)(
    'leaves the hold recorded and unfiled when the %s step answers %i',
    async (step, status) => {
      const ctx = setup({ status: { [step]: status } });
      await ctx.sink.hold(heldFixture());
      expect(ctx.readRecords()).toHaveLength(1);
      expect(ctx.readRecords()[0]).not.toHaveProperty('filed');
      expect(ctx.reports.join('\n')).toContain(`status ${status}`);
      if (step !== 'create') expect(ctx.tracker.issues).toHaveLength(0);
    }
  );

  it('retries the older unfiled hold along with a new one', async () => {
    const ctx = setup({ down: true });
    await ctx.sink.hold(heldFixture());
    const healed = makeTracker({}, ctx.rig.publicKeyPem);
    const next = createHoldSink(ctx.rig.config({ transport: healed.transport }));
    await next.hold(heldFixture({ reason: 'reported-error' }));
    expect(healed.issues).toHaveLength(2);
    expect(healed.tokenRequests()).toBe(1);
  });

  it('stops at the first failure instead of trying every record against a dead network', async () => {
    const ctx = setup({ down: true });
    await ctx.sink.hold(heldFixture());
    await ctx.sink.hold(heldFixture({ reason: 'reported-error' }));
    const before = ctx.tracker.requests.length;
    await ctx.sink.hold(heldFixture({ at: 'professional' }));
    expect(ctx.tracker.requests.length - before).toBe(1);
  });

  it('sends nothing once the call budget is spent', async () => {
    let clock = 0;
    const ctx = setup(
      { onRequest: () => (clock += 30_000) },
      { now: () => clock, filingBudgetMs: 40_000 }
    );
    await ctx.sink.hold(heldFixture());
    expect(ctx.tracker.requests).toHaveLength(2);
    expect(ctx.readRecords()[0]).not.toHaveProperty('filed');
    expect(ctx.reports.join('\n')).toContain('the filing budget for this call is spent');
  });

  it('gives each request no more than the per-request limit or the budget left', async () => {
    const ctx = setup({}, { requestTimeoutMs: 5_000 });
    await ctx.sink.hold(heldFixture());
    expect(ctx.tracker.timeouts.every((ms) => ms <= 5_000)).toBe(true);
  });
});

describe('a record that is not whole', () => {
  it('is rewritten and refiled by marker when its file is unreadable JSON', async () => {
    const ctx = setup({ down: true });
    await ctx.sink.hold(heldFixture());
    const file = join(ctx.recordDir, ctx.recordFiles()[0] as string);
    writeFileSync(file, '{ not json');
    const healed = makeTracker({}, ctx.rig.publicKeyPem);
    healed.seed({ title: 'e', body: holdMarker(holdKey(heldFixture())), labels: [...LABELS] });
    await createHoldSink(ctx.rig.config({ transport: healed.transport })).hold(heldFixture());
    expect(healed.issues).toHaveLength(1);
    expect(ctx.readRecords()[0]).toMatchObject({ filed: { number: 1000 } });
  });

  it('is not trusted when its fields do not hash to the name it is kept under', async () => {
    const ctx = setup({ down: true });
    await ctx.sink.hold(heldFixture());
    const file = join(ctx.recordDir, ctx.recordFiles()[0] as string);
    const record = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...record, reason: 'gate-red' }));
    await createHoldSink(
      ctx.rig.config({ transport: makeTracker({ down: true }).transport })
    ).settle();
    const gauge = readFileSync(ctx.rig.gaugeFile, 'utf8');
    expect(gauge).toContain('ring_controller_hold_records_unreadable 1');
    expect(gauge).not.toContain('gate-red');
  });

  it('counts a filed marker that is not a positive whole number as unreadable', async () => {
    const ctx = setup({ down: true });
    await ctx.sink.hold(heldFixture());
    const file = join(ctx.recordDir, ctx.recordFiles()[0] as string);
    const record = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...record, filed: { number: 'one' } }));
    await createHoldSink(
      ctx.rig.config({ transport: makeTracker({ down: true }).transport })
    ).settle();
    expect(readFileSync(ctx.rig.gaugeFile, 'utf8')).toContain(
      'ring_controller_hold_records_unreadable 1'
    );
  });
});

describe('the gauge and settling', () => {
  it('drops the unfiled sample once the item is filed', async () => {
    const ctx = setup();
    await ctx.sink.hold(heldFixture());
    const gauge = readFileSync(ctx.rig.gaugeFile, 'utf8');
    expect(gauge).toContain('ring_controller_hold_open{reason="unhealthy",ring="entry"} 1');
    expect(gauge).not.toMatch(/ring_controller_hold_unfiled_since_seconds\{/);
  });

  it('counts holds of one reason and ring once per label set', async () => {
    const ctx = setup({ down: true });
    await ctx.sink.hold(heldFixture());
    await ctx.sink.hold(heldFixture({ digest: OTHER_DIGEST }));
    const gauge = readFileSync(ctx.rig.gaugeFile, 'utf8');
    expect(gauge).toContain('ring_controller_hold_open{reason="unhealthy",ring="entry"} 2');
  });

  it('drops a filed hold of an older release when a newer one is held, and keeps an unfiled one', async () => {
    const ctx = setup();
    await ctx.sink.hold(heldFixture());
    await ctx.sink.hold(heldFixture({ digest: OTHER_DIGEST }));
    expect(ctx.recordFiles()).toEqual([`${holdKey(heldFixture({ digest: OTHER_DIGEST }))}.json`]);

    const down = setup({ down: true });
    await down.sink.hold(heldFixture());
    await down.sink.hold(heldFixture({ digest: OTHER_DIGEST }));
    expect(down.recordFiles()).toHaveLength(2);
  });

  it('settle drops filed holds, keeps unfiled ones and zeroes the gauge for a clean release', async () => {
    const ctx = setup();
    await ctx.sink.hold(heldFixture());
    await ctx.sink.settle();
    expect(ctx.recordFiles()).toHaveLength(0);
    expect(readFileSync(ctx.rig.gaugeFile, 'utf8')).not.toMatch(/hold_open\{/);

    const down = setup({ down: true });
    await down.sink.hold(heldFixture());
    await down.sink.settle();
    expect(down.recordFiles()).toHaveLength(1);
    expect(readFileSync(down.rig.gaugeFile, 'utf8')).toMatch(/hold_open\{/);
  });

  it('settle files a hold the network refused earlier', async () => {
    const ctx = setup({ down: true });
    await ctx.sink.hold(heldFixture());
    const healed = makeTracker({}, ctx.rig.publicKeyPem);
    await createHoldSink(ctx.rig.config({ transport: healed.transport })).settle();
    expect(healed.issues).toHaveLength(1);
  });

  it('renders a valid empty gauge', () => {
    expect(renderGauge([], 0)).toContain('ring_controller_hold_records_unreadable 0');
  });
});

describe('configuration', () => {
  const bad: [string, (c: HoldSinkConfig) => HoldSinkConfig][] = [
    ['a relative state directory', (c) => ({ ...c, stateDir: 'state' })],
    ['a gauge file that is not .prom', (c) => ({ ...c, gaugeFile: join(c.stateDir, 'g.txt') })],
    ['a relative key path', (c) => ({ ...c, filing: { ...c.filing, keyFile: 'key.pem' } })],
    ['a non-numeric app id', (c) => ({ ...c, filing: { ...c.filing, appId: 'abc' } })],
    [
      'a non-numeric installation id',
      (c) => ({ ...c, filing: { ...c.filing, installationId: '' } }),
    ],
    ['a repository that is not org/name', (c) => ({ ...c, filing: { ...c.filing, repo: 'x' } })],
    ['no labels', (c) => ({ ...c, filing: { ...c.filing, labels: [] } })],
    [
      'a label with a control character',
      (c) => ({ ...c, filing: { ...c.filing, labels: ['a\nb'] } }),
    ],
    ['a zero request limit', (c) => ({ ...c, requestTimeoutMs: 0 })],
    ['a fractional budget', (c) => ({ ...c, filingBudgetMs: 1.5 })],
  ];
  it.each(bad)('refuses %s before anything is touched', (_name, change) => {
    const rig = makeRig();
    expect(() => createHoldSink(change(rig.config()))).toThrow();
  });
});

describe('the default transport', () => {
  it('sends the request through fetch with its own timeout and parses JSON', async () => {
    const fetchStub = vi.fn(async () => new Response('{"ok":true}', { status: 201 }));
    vi.stubGlobal('fetch', fetchStub);
    const response = await fetchTransport(
      { method: 'POST', url: 'https://api.github.com/x', headers: { A: 'b' }, body: '{}' },
      1000
    );
    expect(response).toEqual({ status: 201, body: { ok: true } });
    expect(fetchStub).toHaveBeenCalledOnce();
    const init = (fetchStub.mock.calls[0] as unknown as [string, FetchInit])[1];
    expect(init.redirect).toBe('error');
  });

  it('returns an undefined body for an answer that is not JSON', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('<html>', { status: 502 }))
    );
    const response = await fetchTransport(
      { method: 'GET', url: 'https://api.github.com/x', headers: {} },
      1000
    );
    expect(response).toEqual({ status: 502, body: undefined });
  });

  it('is the transport used when none is injected', async () => {
    const rig = makeRig();
    const fetchStub = vi.fn(async () => {
      throw new Error('offline');
    });
    vi.stubGlobal('fetch', fetchStub);
    await createHoldSink(rig.config()).hold(heldFixture());
    expect(fetchStub).toHaveBeenCalledOnce();
  });
});
