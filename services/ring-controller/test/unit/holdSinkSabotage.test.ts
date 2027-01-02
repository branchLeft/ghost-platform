/**
 * Sabotage pairs for the hold sink. Each breaks one real line of `src/` in a
 * throwaway copy, asserts the property FAILS on that copy (red), then asserts
 * it HOLDS on the real module (green). A mutation that does not apply throws.
 */
import { mkdir, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { makeTempDir } from '../../src/atomicFile.js';
import * as realFiler from '../../src/holdFiler.js';
import { GAUGE_FILE_NAME } from '../../src/holdGauge.js';
import {
  createFileHoldRecordStore,
  holdKey,
  type HoldRecordStore,
} from '../../src/holdRecordStore.js';
import * as realSink from '../../src/holdSink.js';
import { removeAll } from './helpers/chainFixtures.js';
import {
  fakeClock,
  fakeFiler,
  fakeTracker,
  held,
  T0,
  writeAppKey,
} from './helpers/holdFixtures.js';
import { cleanupSabotageTmp, importSabotaged, type Mutation } from './helpers/sourceSabotage.js';

type SinkModule = Pick<typeof realSink, 'createHoldSink' | 'createHoldSinkFromEnv'>;
type FilerModule = Pick<typeof realFiler, 'createGitHubAppHoldFiler'>;

const dirs: string[] = [];
afterEach(async () => {
  await removeAll(dirs);
});
afterAll(() => {
  cleanupSabotageTmp();
});

const sabotagedSink = (m: Mutation) => importSabotaged<SinkModule>('holdSink.ts', [m]);
const sabotagedFiler = (m: Mutation) => importSabotaged<FilerModule>('holdFiler.ts', [m]);

async function pair<M>(
  mutated: Promise<M>,
  real: M,
  scenario: (mod: M) => Promise<boolean>
): Promise<void> {
  expect(await scenario(await mutated)).toBe(false);
  expect(await scenario(real)).toBe(true);
}

async function dir(): Promise<string> {
  const d = await makeTempDir('ring-controller-hold-sabotage-');
  dirs.push(d);
  return d;
}

describe('hold() reports raised only after the durable write', () => {
  /** A hold on a store whose write fails: it must reject, with no gauge written. */
  async function failingWrite(mod: SinkModule): Promise<boolean> {
    const root = await dir();
    const gaugeDir = join(root, 'gauge');
    await mkdir(gaugeDir);
    const real = createFileHoldRecordStore(join(root, 'holds'));
    const store: HoldRecordStore = {
      ...real,
      write: async () => {
        throw new Error('disk full');
      },
    };
    const sink = mod.createHoldSink({ store, gaugeDir, filer: fakeFiler(), clock: fakeClock() });
    const rejected = await sink.hold(held()).then(
      () => false,
      () => true
    );
    return rejected && (await readdir(gaugeDir)).length === 0;
  }

  /** A hold on a store whose write is slow: when hold() resolves the record must be there. */
  async function slowWrite(mod: SinkModule): Promise<boolean> {
    const root = await dir();
    const gaugeDir = join(root, 'gauge');
    await mkdir(gaugeDir);
    const real = createFileHoldRecordStore(join(root, 'holds'));
    const store: HoldRecordStore = {
      ...real,
      write: async (record) => {
        await new Promise((r) => setTimeout(r, 40));
        await real.write(record);
      },
    };
    const sink = mod.createHoldSink({ store, gaugeDir, filer: fakeFiler(), clock: fakeClock() });
    await sink.hold(held());
    return (await real.read(holdKey(held()))) !== undefined;
  }

  it('a write error swallowed counts the hold as raised (red); the real sink rejects (green)', async () => {
    await pair(
      sabotagedSink({
        file: 'holdSink.ts',
        find: '      await store.write(record);\n    } else if',
        replace: '      await store.write(record).catch(() => undefined);\n    } else if',
      }),
      realSink,
      failingWrite
    );
  });

  it('a write not awaited resolves before the record exists (red); the real sink waits (green)', async () => {
    await pair(
      sabotagedSink({
        file: 'holdSink.ts',
        find: '      await store.write(record);\n    } else if',
        replace: '      void store.write(record);\n    } else if',
      }),
      realSink,
      slowWrite
    );
  });
});

describe('a filer that throws never stops a hold from standing', () => {
  /** The filer throws on every call. The hold must still resolve, with its record and its gauge. */
  async function holdStands(mod: SinkModule): Promise<boolean> {
    const root = await dir();
    const gaugeDir = join(root, 'gauge');
    await mkdir(gaugeDir);
    const store = createFileHoldRecordStore(join(root, 'holds'));
    const filer = fakeFiler();
    filer.failWith = new Error('tracker down');
    const sink = mod.createHoldSink({ store, gaugeDir, filer, clock: fakeClock() });
    const resolved = await sink.hold(held()).then(
      () => true,
      () => false
    );
    const gauge = await readFile(join(gaugeDir, GAUGE_FILE_NAME), 'utf8').catch(() => '');
    return (
      resolved &&
      (await store.list()).length === 1 &&
      gauge.includes('ring_controller_hold_open{reason="consent-required",ring="preflight"} 1')
    );
  }

  it('a hold that files before it returns fails with the filer (red); the real hold stands (green)', async () => {
    await pair(
      sabotagedSink({
        file: 'holdSink.ts',
        find: '    await publish();\n  }\n\n  async function fileUnfiled',
        replace:
          '    await filer.file((await store.read(key)) as HoldRecord);\n    await publish();\n  }\n\n  async function fileUnfiled',
      }),
      realSink,
      holdStands
    );
  });
});

describe('a duplicate hold files nothing, and a filed record is never filed again', () => {
  async function onePerHold(mod: SinkModule): Promise<boolean> {
    const root = await dir();
    const gaugeDir = join(root, 'gauge');
    await mkdir(gaugeDir);
    const store = createFileHoldRecordStore(join(root, 'holds'));
    const filer = fakeFiler();
    const sink = mod.createHoldSink({ store, gaugeDir, filer, clock: fakeClock() });
    await sink.hold(held());
    await sink.fileUnfiled();
    await sink.hold(held());
    await sink.fileUnfiled();
    return filer.calls.length === 1;
  }

  it('a hold that ignores its own record raises and files again (red); the real sink does not (green)', async () => {
    await pair(
      sabotagedSink({
        file: 'holdSink.ts',
        find: 'const existing = await store.read(key);',
        replace: 'const existing = (await store.read(key), undefined);',
      }),
      realSink,
      onePerHold
    );
  });

  /** A filed record, read again on a later tick, must not reach the filer again: idempotence is the record's. */
  async function filedOnce(mod: SinkModule): Promise<boolean> {
    const root = await dir();
    const gaugeDir = join(root, 'gauge');
    await mkdir(gaugeDir);
    const store = createFileHoldRecordStore(join(root, 'holds'));
    const filer = fakeFiler();
    const sink = mod.createHoldSink({ store, gaugeDir, filer, clock: fakeClock() });
    await sink.hold(held());
    await sink.fileUnfiled();
    await sink.fileUnfiled();
    return filer.calls.length === 1;
  }

  it('a sink that files a filed record again files two items (red); the real sink files one (green)', async () => {
    await pair(
      sabotagedSink({
        file: 'holdSink.ts',
        find: '      if (record.filed !== undefined) continue;',
        replace: '',
      }),
      realSink,
      filedOnce
    );
  });
});

describe('the filer makes no read of the tracker', () => {
  async function filerOn(
    mod: FilerModule,
    fetchFor: (t: ReturnType<typeof fakeTracker>) => typeof fetch
  ) {
    const root = await dir();
    const keyPath = await writeAppKey(root);
    const tracker = fakeTracker('1', realFiler.TRACKER_REPO);
    const filer = mod.createGitHubAppHoldFiler(
      { appId: '1', installationId: '2', keyPath },
      { fetch: fetchFor(tracker), now: () => T0 }
    );
    return { tracker, filer };
  }

  /** A client that refuses every read: the item must still be filed with writes only. */
  const refusesReads =
    (tracker: ReturnType<typeof fakeTracker>): typeof fetch =>
    async (url, init) => {
      if ((init?.method ?? 'GET') === 'GET') {
        return new Response('{"message":"refused"}', { status: 403 });
      }
      return tracker.fetch(url, init);
    };

  async function filedWithWritesOnly(mod: FilerModule): Promise<boolean> {
    const { tracker, filer } = await filerOn(mod, refusesReads);
    const filed = await filer
      .file({
        schema: 1,
        key: holdKey(held()),
        digest: held().digest,
        releaseVersion: held().version,
        reason: held().reason,
        ring: held().at,
        raisedAt: T0,
        attempts: 0,
      })
      .then(
        () => true,
        () => false
      );
    return filed && tracker.issues.length === 1;
  }

  it('a filer that reads the tracker before it files cannot file under a refusing client (red); the real filer files (green)', async () => {
    await pair(
      sabotagedFiler({
        file: 'holdFiler.ts',
        find: '      const token = await mintToken();\n      const item = buildHoldItem(record);',
        replace:
          "      const token = await mintToken();\n      const probe = await doFetch(`${API_ROOT}/repos/${repo}/issues?per_page=1`, { headers: { Authorization: `Bearer ${token}` } });\n      if (!probe.ok) throw new HoldFilingError('tracker-refused');\n      const item = buildHoldItem(record);",
      }),
      realFiler,
      filedWithWritesOnly
    );
  });
});

describe('a missing key never counts as filed', () => {
  /** The key is not placed and the tracker would take any token: nothing may be filed or recorded as filed. */
  async function neverFiled(filerModule: FilerModule, sinkModule: SinkModule): Promise<boolean> {
    const root = await dir();
    const gaugeDir = join(root, 'gauge');
    await mkdir(gaugeDir);
    const tracker = fakeTracker('1', realFiler.TRACKER_REPO);
    const anyToken: typeof fetch = async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path.startsWith('/app/installations/')) {
        return new Response(JSON.stringify({ token: 'installation-token' }), { status: 201 });
      }
      // A tracker that takes any bearer: the worst case, where only the filer can refuse.
      const headers = new Headers(init?.headers);
      headers.set('Authorization', 'Bearer installation-token');
      return tracker.fetch(url, { ...init, headers });
    };
    const store = createFileHoldRecordStore(join(root, 'holds'));
    const filer = filerModule.createGitHubAppHoldFiler(
      { appId: '1', installationId: '2', keyPath: join(root, 'not-placed.pem') },
      { fetch: anyToken, now: () => T0 }
    );
    const sink = sinkModule.createHoldSink({ store, gaugeDir, filer, clock: fakeClock() });
    await sink.hold(held());
    await sink.fileUnfiled();
    const [record] = await store.list();
    const gauge = await readFile(join(gaugeDir, GAUGE_FILE_NAME), 'utf8');
    return (
      record?.filed === undefined &&
      tracker.issues.length === 0 &&
      gauge.includes('ring_controller_hold_unfiled_age_seconds{')
    );
  }

  it('a filer that carries on without the key files the item (red); the real filer refuses (green)', async () => {
    const mutated = await sabotagedFiler({
      file: 'holdFiler.ts',
      find: "throw new HoldFilingError('key-absent');",
      replace: "return 'no-key';",
    });
    expect(await neverFiled(mutated, realSink)).toBe(false);
    expect(await neverFiled(realFiler, realSink)).toBe(true);
  });

  it('a sink that records a failed filing as filed hides the incident (red); the real sink keeps it unfiled (green)', async () => {
    const mutated = await sabotagedSink({
      file: 'holdSink.ts',
      find: 'await store.write({ ...record, attempts: record.attempts + 1, lastFailure: code });',
      replace:
        'await store.write({ ...record, attempts: record.attempts + 1, filed: { number: 0, url: "", at: clock.now() } });',
    });
    expect(await neverFiled(realFiler, mutated)).toBe(false);
    expect(await neverFiled(realFiler, realSink)).toBe(true);
  });
});

describe('empty App inputs build a sink that records and alerts, and files nothing', () => {
  // The host's rendered shape: both ids empty, the key file path still set.
  const env = (root: string): Record<string, string | undefined> => ({
    RING_CONTROLLER_STATE_DIR: join(root, 'state'),
    RING_CONTROLLER_HOLD_GAUGE_DIR: join(root, 'gauge'),
    RING_CONTROLLER_HOLD_APP_ID: '',
    RING_CONTROLLER_HOLD_APP_INSTALLATION_ID: '',
    RING_CONTROLLER_HOLD_APP_KEY_FILE: '/keys/app.pem',
  });

  /** Builds from empty inputs, holds, and ticks. It must not throw and must leave the hold recorded and the gauge set. */
  async function buildsAndRecords(mod: SinkModule): Promise<boolean> {
    const root = await dir();
    await mkdir(join(root, 'gauge'));
    let sink: realSink.HoldSink;
    try {
      sink = mod.createHoldSinkFromEnv(env(root), fakeClock(), (async () => {
        throw new Error('no request may be made');
      }) as unknown as typeof fetch);
    } catch {
      return false;
    }
    await sink.hold(held());
    const filed = await sink.fileUnfiled();
    const gauge = await readFile(join(root, 'gauge', GAUGE_FILE_NAME), 'utf8');
    return filed.filed === 0 && gauge.includes('ring_controller_hold_open{');
  }

  it('a sink that reads the key path when deciding unconfigured throws on the host shape (red); the real one builds (green)', async () => {
    await pair(
      sabotagedSink({
        file: 'holdSink.ts',
        find: "(name) => (env[name] ?? '') === ''",
        replace:
          "(name) => (env[name] ?? '') === '' && (env['RING_CONTROLLER_HOLD_APP_KEY_FILE'] ?? '') === ''",
      }),
      realSink,
      buildsAndRecords
    );
  });
});

describe('a lost create answer is never created again', () => {
  /** The create's answer is lost on the first tick; a later tick must not create again. */
  async function oneCreate(mod: SinkModule): Promise<boolean> {
    const root = await dir();
    const gaugeDir = join(root, 'gauge');
    await mkdir(gaugeDir);
    const store = createFileHoldRecordStore(join(root, 'holds'));
    const filer = fakeFiler();
    const clock = fakeClock();
    const sink = mod.createHoldSink({ store, gaugeDir, filer, clock });
    await sink.hold(held());
    filer.failWith = new realFiler.HoldFilingError('create-unanswered');
    await sink.fileUnfiled();
    filer.failWith = undefined;
    clock.advance(30 * 60_000);
    await sink.fileUnfiled();
    return filer.calls.length === 1;
  }

  it('a sink that ignores the attempted mark creates again (red); the real sink does not (green)', async () => {
    await pair(
      sabotagedSink({
        file: 'holdSink.ts',
        find: '      if (record.attemptedAt !== undefined) {',
        replace: '      if (false) {',
      }),
      realSink,
      oneCreate
    );
  });
});

describe('a refused label is retried once without labels', () => {
  /** The tracker has no `incident` label; the item must still be filed, once. */
  async function filedWithoutLabels(mod: FilerModule): Promise<boolean> {
    const root = await dir();
    const keyPath = await writeAppKey(root);
    const tracker = fakeTracker('1', realFiler.TRACKER_REPO);
    const filer = mod.createGitHubAppHoldFiler(
      { appId: '1', installationId: '2', keyPath },
      { fetch: tracker.fetch, now: () => T0 }
    );
    const filed = await filer
      .file({
        schema: 1,
        key: holdKey(held()),
        digest: held().digest,
        releaseVersion: held().version,
        reason: held().reason,
        ring: held().at,
        raisedAt: T0,
        attempts: 0,
      })
      .then(
        () => true,
        () => false
      );
    return filed && tracker.issues.length === 1;
  }

  it('a filer that does not retry a refused label cannot file (red); the real filer retries (green)', async () => {
    await pair(
      sabotagedFiler({
        file: 'holdFiler.ts',
        find: '        created = await createIssue(token, { title: item.title, body: item.body });',
        replace: "        throw new HoldFilingError('tracker-refused');",
      }),
      realFiler,
      filedWithoutLabels
    );
  });
});
