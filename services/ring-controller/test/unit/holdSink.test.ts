import { mkdir, readFile, readdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeTempDir } from '../../src/atomicFile.js';
import { GAUGE_FILE_NAME } from '../../src/holdGauge.js';
import { HoldFilingError } from '../../src/holdFiler.js';
import {
  HoldRecordError,
  createFileHoldRecordStore,
  holdKey,
  type HoldRecord,
  type HoldRecordStore,
} from '../../src/holdRecordStore.js';
import {
  HOLD_ENV,
  HoldSinkConfigError,
  createHoldSink,
  createHoldSinkFromEnv,
} from '../../src/holdSink.js';
import { DIGEST_B, removeAll } from './helpers/chainFixtures.js';
import { fakeClock, fakeFiler, held } from './helpers/holdFixtures.js';

const dirs: string[] = [];
afterEach(async () => {
  await removeAll(dirs);
});

async function setup() {
  const root = await makeTempDir('ring-controller-hold-');
  dirs.push(root);
  const recordDir = join(root, 'holds');
  const gaugeDir = join(root, 'gauge');
  await mkdir(gaugeDir);
  const store = createFileHoldRecordStore(recordDir);
  const filer = fakeFiler();
  const clock = fakeClock();
  const sink = createHoldSink({ store, gaugeDir, filer, clock });
  const gauge = () => readFile(join(gaugeDir, GAUGE_FILE_NAME), 'utf8');
  return { root, recordDir, gaugeDir, store, filer, clock, sink, gauge };
}

describe('hold() raises a hold only once it is durable and alerted', () => {
  it('writes the record and the gauge, files nothing, and resolves', async () => {
    const { sink, store, filer, gauge } = await setup();
    await sink.hold(held({ tenantId: 'member-0001' }));

    const records = await store.list();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      reason: 'consent-required',
      ring: 'preflight',
      tenantId: 'member-0001',
      attempts: 0,
    });
    expect(records[0]?.filed).toBeUndefined();
    expect(await gauge()).toContain(
      'ring_controller_hold_open{reason="consent-required",ring="preflight"} 1'
    );
    expect(filer.calls).toHaveLength(0);
  });

  it('a filer that throws leaves the hold recorded and the gauge raised: hold() never calls the filer', async () => {
    const { sink, store, filer, gauge } = await setup();
    filer.failWith = new Error('tracker down');
    await expect(sink.hold(held())).resolves.toBeUndefined();
    expect(await store.list()).toHaveLength(1);
    expect(await gauge()).toContain(
      'ring_controller_hold_open{reason="consent-required",ring="preflight"} 1'
    );
    expect(filer.calls).toHaveLength(0);
  });

  it('has the record on disk by the time it resolves', async () => {
    const { root, gaugeDir, filer, clock } = await setup();
    const real = createFileHoldRecordStore(join(root, 'holds'));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow: HoldRecordStore = { ...real, write: async (r) => (await gate, real.write(r)) };
    const sink = createHoldSink({ store: slow, gaugeDir, filer, clock });

    let settled = false;
    const pending = sink.hold(held()).then(() => {
      settled = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);
    release();
    await pending;
    expect(await real.read(holdKey(held()))).toBeDefined();
  });

  it('rejects, with no gauge and no filing, when the record cannot be written', async () => {
    const { root, gaugeDir, filer, clock } = await setup();
    await writeFile(join(root, 'not-a-dir'), '');
    const sink = createHoldSink({
      store: createFileHoldRecordStore(join(root, 'not-a-dir', 'holds')),
      gaugeDir,
      filer,
      clock,
    });
    await expect(sink.hold(held())).rejects.toThrow();
    expect(await readdir(gaugeDir)).toEqual([]);
    expect(filer.calls).toHaveLength(0);
  });

  it('rejects when the gauge cannot be written, and rejects again on the next tick rather than counting it raised', async () => {
    const { root, store, filer, clock } = await setup();
    const sink = createHoldSink({ store, gaugeDir: join(root, 'missing'), filer, clock });
    await expect(sink.hold(held())).rejects.toThrow();
    await expect(sink.hold(held())).rejects.toThrow();
  });

  it('rejects on a record it cannot read for the same hold, and never treats it as absent', async () => {
    const { recordDir, sink } = await setup();
    await sink.hold(held());
    const [name] = await readdir(recordDir);
    await writeFile(join(recordDir, name as string), '{"not":"a record"}');
    await expect(sink.hold(held())).rejects.toBeInstanceOf(HoldRecordError);
  });

  it('a corrupt record does not stop a new hold from raising its alert: the gauge skips it and counts it', async () => {
    const { recordDir, sink, gauge } = await setup();
    await sink.hold(held());
    const [name] = await readdir(recordDir);
    await writeFile(join(recordDir, name as string), '{"not":"a record"}');
    await sink.hold(held({ reason: 'gate-red' }));
    const text = await gauge();
    expect(text).toContain('ring_controller_hold_open{reason="gate-red",ring="preflight"} 1');
    expect(text).toContain('ring_controller_hold_records_unreadable 1');
  });

  it('reports zero unreadable records when every record reads', async () => {
    const { sink, gauge } = await setup();
    await sink.hold(held());
    expect(await gauge()).toContain('ring_controller_hold_records_unreadable 0');
  });

  it('a holds directory that cannot be read is counted as unreadable, and filing and resolving still complete', async () => {
    const { root, gaugeDir, filer, clock } = await setup();
    await writeFile(join(root, 'not-a-dir'), '');
    const sink = createHoldSink({
      store: createFileHoldRecordStore(join(root, 'not-a-dir', 'holds')),
      gaugeDir,
      filer,
      clock,
    });
    await expect(sink.fileUnfiled()).resolves.toEqual({ filed: 0, failed: 0 });
    await expect(sink.resolve(DIGEST_B)).resolves.toBe(0);
    expect(await readFile(join(gaugeDir, GAUGE_FILE_NAME), 'utf8')).toContain(
      'ring_controller_hold_records_unreadable 1'
    );
  });

  it('removes a temp file a crash left behind, and keeps one that is fresh', async () => {
    const { sink, gaugeDir, recordDir } = await setup();
    await sink.hold(held());
    const old = join(gaugeDir, '.abc123xyz.tmp');
    const fresh = join(gaugeDir, '.fresh456.tmp');
    const oldRecord = join(recordDir, '.def789.tmp');
    await writeFile(old, 'partial');
    await writeFile(fresh, 'partial');
    await writeFile(oldRecord, 'partial');
    const twoHoursAgo = (Date.now() - 2 * 60 * 60 * 1000) / 1000;
    await utimes(old, twoHoursAgo, twoHoursAgo);
    await utimes(oldRecord, twoHoursAgo, twoHoursAgo);
    await sink.hold(held({ reason: 'gate-red' }));
    expect(await readdir(gaugeDir)).not.toContain('.abc123xyz.tmp');
    expect(await readdir(gaugeDir)).toContain('.fresh456.tmp');
    expect(await readdir(recordDir)).not.toContain('.def789.tmp');
  });
});

describe("concurrent calls on one sink keep each other's writes", () => {
  it('a resolve that lands while a filing is in flight is not lost, and the filed item is kept', async () => {
    const { sink, store, gaugeDir, clock } = await setup();
    await sink.hold(held());
    const slow = {
      async file() {
        await new Promise((r) => setTimeout(r, 30));
        return { number: 7, url: 'https://tracker.invalid/7' };
      },
    };
    const busy = createHoldSink({ store, gaugeDir, filer: slow, clock });
    await Promise.all([busy.fileUnfiled(), busy.resolve(held().digest)]);
    const [record] = await store.list();
    expect(record?.filed).toMatchObject({ number: 7 });
    expect(record?.resolvedAt).toBeDefined();
  });
});

describe('a duplicate hold raises nothing twice', () => {
  it('keeps one record, its first time, and files one item across repeated holds and ticks', async () => {
    const { sink, store, filer, clock } = await setup();
    await sink.hold(held());
    await sink.fileUnfiled();
    clock.advance(300_000);
    await sink.hold(held());
    await sink.fileUnfiled();
    await sink.fileUnfiled();

    const records = await store.list();
    expect(records).toHaveLength(1);
    expect(records[0]?.raisedAt).toBe(fakeClock().now());
    expect(filer.calls).toHaveLength(1);
  });

  it('is the same hold after a restart: a new sink on the same directory files nothing more', async () => {
    const { store, gaugeDir, filer, clock, sink } = await setup();
    await sink.hold(held());
    await sink.fileUnfiled();

    const restarted = createHoldSink({ store, gaugeDir, filer, clock });
    await restarted.hold(held());
    await restarted.fileUnfiled();
    expect(filer.calls).toHaveLength(1);
  });

  it('keys on digest, reason and ring: any one different is another hold, the tenant and version are not', async () => {
    const { sink, store } = await setup();
    await sink.hold(held());
    await sink.hold(held({ digest: DIGEST_B }));
    await sink.hold(held({ reason: 'gate-red' }));
    await sink.hold(held({ at: 'demos' }));
    await sink.hold(held({ tenantId: 'member-0002', version: '6.1.1', detail: 'other words' }));
    expect(await store.list()).toHaveLength(4);
  });
});

describe('filing is retried every tick and never counted before it happens', () => {
  it('leaves a failed filing unfiled, with a code, and files it on a later tick', async () => {
    const { sink, store, filer, gauge, clock } = await setup();
    await sink.hold(held());
    filer.failWith = new HoldFilingError('key-absent');
    clock.advance(30 * 60_000);
    expect(await sink.fileUnfiled()).toEqual({ filed: 0, failed: 1 });

    const [failed] = await store.list();
    expect(failed).toMatchObject({ attempts: 1, lastFailure: 'key-absent' });
    expect(failed?.filed).toBeUndefined();
    expect(await gauge()).toContain(
      'ring_controller_hold_unfiled_age_seconds{reason="consent-required",ring="preflight"} 1800'
    );

    filer.failWith = undefined;
    clock.advance(31 * 60_000);
    expect(await sink.fileUnfiled()).toEqual({ filed: 1, failed: 0 });
    const [done] = await store.list();
    expect(done?.filed?.number).toBe(102);
    expect(done?.lastFailure).toBeUndefined();
    expect(await gauge()).not.toContain('unfiled_age_seconds{');
    expect(filer.calls).toHaveLength(2);
  });

  it('does not throw for any failure the filer raises', async () => {
    const { sink, filer, store } = await setup();
    await sink.hold(held());
    filer.failWith = new Error('boom');
    await expect(sink.fileUnfiled()).resolves.toEqual({ filed: 0, failed: 1 });
    expect((await store.list())[0]?.lastFailure).toBe('unanswered');
  });

  it('a create whose answer was lost is never created again, and its record says so', async () => {
    const { sink, store, filer, clock } = await setup();
    await sink.hold(held());
    filer.failWith = new HoldFilingError('create-unanswered');
    expect(await sink.fileUnfiled()).toEqual({ filed: 0, failed: 1 });
    expect((await store.list())[0]).toMatchObject({ lastFailure: 'unanswered' });
    expect((await store.list())[0]?.attemptedAt).toBeDefined();

    filer.failWith = undefined;
    clock.advance(30 * 60_000);
    expect(await sink.fileUnfiled()).toEqual({ filed: 0, failed: 1 });
    expect(filer.calls).toHaveLength(1);
    expect((await store.list())[0]?.filed).toBeUndefined();
  });

  it('a definite refusal clears the mark, so the next tick may file', async () => {
    const { sink, store, filer } = await setup();
    await sink.hold(held());
    filer.failWith = new HoldFilingError('tracker-refused');
    await sink.fileUnfiled();
    expect((await store.list())[0]?.attemptedAt).toBeUndefined();
    filer.failWith = undefined;
    expect(await sink.fileUnfiled()).toEqual({ filed: 1, failed: 0 });
  });

  it('counts holds sharing reason and ring as one series, so the file never repeats a series', async () => {
    const { sink, gauge } = await setup();
    await sink.hold(held());
    await sink.hold(held({ digest: DIGEST_B }));
    const text = await gauge();
    expect(text.match(/ring_controller_hold_open\{/g)).toHaveLength(1);
    expect(text).toContain(
      'ring_controller_hold_open{reason="consent-required",ring="preflight"} 2'
    );
  });
});

describe('what a record, a gauge and an item may carry', () => {
  it('keeps detail out of the record and the gauge, and the digest and member id out of the gauge', async () => {
    const { sink, recordDir, gauge } = await setup();
    await sink.hold(held({ tenantId: 'member-0001', detail: 'probe said: token=abc123secret' }));
    const [name] = await readdir(recordDir);
    const onDisk = await readFile(join(recordDir, name as string), 'utf8');
    expect(onDisk).not.toContain('abc123secret');
    const text = await gauge();
    expect(text).not.toContain('abc123secret');
    expect(text).not.toContain('member-0001');
    expect(text).not.toContain('sha256');
  });
});

describe('resolve() stops the alert and leaves the incident', () => {
  it('drops an open hold from the gauge, keeps its record and its filed item, and a repeat re-opens without refiling', async () => {
    const { sink, store, filer, gauge } = await setup();
    await sink.hold(held());
    await sink.fileUnfiled();
    expect(await sink.resolve(held().digest)).toBe(1);
    expect(await gauge()).not.toContain('hold_open{');
    expect((await store.list())[0]?.resolvedAt).toBeDefined();

    await sink.hold(held());
    await sink.fileUnfiled();
    expect(await gauge()).toContain('hold_open{reason="consent-required",ring="preflight"} 1');
    expect((await store.list())[0]?.resolvedAt).toBeUndefined();
    expect(filer.calls).toHaveLength(1);
  });

  it('still files a resolved hold that was never filed, because the incident happened', async () => {
    const { sink, filer } = await setup();
    await sink.hold(held());
    await sink.resolve(held().digest);
    await sink.fileUnfiled();
    expect(filer.calls).toHaveLength(1);
  });
});

describe('createHoldSinkFromEnv', () => {
  const good = {
    [HOLD_ENV.stateDir]: '/state',
    [HOLD_ENV.gaugeDir]: '/gauge',
    [HOLD_ENV.appId]: '123',
    [HOLD_ENV.installationId]: '456',
    [HOLD_ENV.appKeyFile]: '/keys/app.pem',
  };

  it('builds with all five inputs, reading no key yet', () => {
    expect(createHoldSinkFromEnv(good).hold).toBeTypeOf('function');
  });

  it('builds with both ids empty even when the key file path is rendered: the host shape', async () => {
    const root = await makeTempDir('ring-controller-hold-roleshape-');
    dirs.push(root);
    const gaugeDir = join(root, 'gauge');
    await mkdir(gaugeDir);
    const env = {
      [HOLD_ENV.stateDir]: join(root, 'state'),
      [HOLD_ENV.gaugeDir]: gaugeDir,
      [HOLD_ENV.appId]: '',
      [HOLD_ENV.installationId]: '',
      [HOLD_ENV.appKeyFile]: '/keys/app.pem',
    };
    const sink = createHoldSinkFromEnv(env, fakeClock(), (async () => {
      throw new Error('no request may be made');
    }) as unknown as typeof fetch);
    await sink.hold(held());
    expect(await sink.fileUnfiled()).toEqual({ filed: 0, failed: 1 });
    expect(await readFile(join(gaugeDir, GAUGE_FILE_NAME), 'utf8')).toContain(
      'ring_controller_hold_open{'
    );
  });

  it.each([HOLD_ENV.appId, HOLD_ENV.installationId])(
    'exactly one id set throws naming the other id: %s empty',
    (name) => {
      const env: Record<string, string | undefined> = { ...good, [name]: '' };
      expect(() => createHoldSinkFromEnv(env)).toThrow(HoldSinkConfigError);
      expect(() => createHoldSinkFromEnv(env)).toThrow(name);
    }
  );

  it.each([HOLD_ENV.appId, HOLD_ENV.installationId, HOLD_ENV.appKeyFile])(
    'names %s when only part of the App is configured',
    (name) => {
      const env: Record<string, string | undefined> = { ...good, [name]: undefined };
      expect(() => createHoldSinkFromEnv(env)).toThrow(HoldSinkConfigError);
      expect(() => createHoldSinkFromEnv(env)).toThrow(name);
    }
  );

  it.each([HOLD_ENV.stateDir, HOLD_ENV.gaugeDir])('names %s when it is missing', (name) => {
    const env: Record<string, string | undefined> = { ...good, [name]: undefined };
    expect(() => createHoldSinkFromEnv(env)).toThrow(HoldSinkConfigError);
    expect(() => createHoldSinkFromEnv(env)).toThrow(name);
  });

  it('with no App inputs at all (unset or empty) builds, records and alerts a hold, and files nothing', async () => {
    const root = await makeTempDir('ring-controller-hold-noapp-');
    dirs.push(root);
    const gaugeDir = join(root, 'gauge');
    await mkdir(gaugeDir);
    const env = {
      [HOLD_ENV.stateDir]: join(root, 'state'),
      [HOLD_ENV.gaugeDir]: gaugeDir,
      [HOLD_ENV.appId]: '',
      [HOLD_ENV.installationId]: '',
      [HOLD_ENV.appKeyFile]: '',
    };
    let networkCalls = 0;
    const fetchImpl = (async () => {
      networkCalls += 1;
      throw new Error('no request may be made');
    }) as unknown as typeof fetch;
    const sink = createHoldSinkFromEnv(env, fakeClock(), fetchImpl);
    await expect(sink.hold(held())).resolves.toBeUndefined();
    const result = await sink.fileUnfiled();
    expect(result).toEqual({ filed: 0, failed: 1 });
    expect(networkCalls).toBe(0);

    const store = createFileHoldRecordStore(join(root, 'state', 'holds'));
    const [record] = await store.list();
    expect(record).toMatchObject({ lastFailure: 'not-configured', attempts: 1 });
    expect(record?.filed).toBeUndefined();
    expect(await readFile(join(gaugeDir, GAUGE_FILE_NAME), 'utf8')).toContain(
      'ring_controller_hold_open{reason="consent-required",ring="preflight"} 1'
    );
  });

  it('refuses a relative path', () => {
    expect(() => createHoldSinkFromEnv({ ...good, [HOLD_ENV.appKeyFile]: 'app.pem' })).toThrow(
      HoldSinkConfigError
    );
  });
});

describe('the record store', () => {
  it('refuses a file whose name is not its key', async () => {
    const { recordDir, sink, store } = await setup();
    await sink.hold(held());
    const [name] = await readdir(recordDir);
    const text = await readFile(join(recordDir, name as string), 'utf8');
    await writeFile(join(recordDir, `${'0'.repeat(64)}.json`), text);
    await expect(store.list()).rejects.toBeInstanceOf(HoldRecordError);
  });

  it('lists nothing before the first hold', async () => {
    const { store } = await setup();
    expect(await store.list()).toEqual([] as HoldRecord[]);
  });
});
