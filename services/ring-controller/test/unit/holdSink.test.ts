import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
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

  it('rejects on a record it cannot read, and never treats it as absent', async () => {
    const { recordDir, sink } = await setup();
    await sink.hold(held());
    const [name] = await readdir(recordDir);
    await writeFile(join(recordDir, name as string), '{"not":"a record"}');
    await expect(sink.hold(held())).rejects.toBeInstanceOf(HoldRecordError);
    await expect(sink.hold(held({ reason: 'gate-red' }))).rejects.toBeInstanceOf(HoldRecordError);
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
    expect((await store.list())[0]?.lastFailure).toBe('unexpected');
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

  it.each(Object.values(HOLD_ENV))('names %s when it is missing', (name) => {
    const env: Record<string, string | undefined> = { ...good, [name]: undefined };
    expect(() => createHoldSinkFromEnv(env)).toThrow(HoldSinkConfigError);
    expect(() => createHoldSinkFromEnv(env)).toThrow(name);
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
