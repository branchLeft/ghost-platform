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

type SinkModule = Pick<typeof realSink, 'createHoldSink'>;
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
        find: '        await store.write(record);\n      } else if',
        replace: '        await store.write(record).catch(() => undefined);\n      } else if',
      }),
      realSink,
      failingWrite
    );
  });

  it('a write not awaited resolves before the record exists (red); the real sink waits (green)', async () => {
    await pair(
      sabotagedSink({
        file: 'holdSink.ts',
        find: '        await store.write(record);\n      } else if',
        replace: '        void store.write(record);\n      } else if',
      }),
      realSink,
      slowWrite
    );
  });
});

describe('a duplicate hold files nothing', () => {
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

  /** The record is lost after a filing (a crash between the two): the tracker itself must still refuse a second item. */
  async function oneItem(mod: FilerModule): Promise<boolean> {
    const root = await dir();
    const keyPath = await writeAppKey(root);
    const tracker = fakeTracker('1', realFiler.TRACKER_REPO);
    const filer = mod.createGitHubAppHoldFiler(
      { appId: '1', installationId: '2', keyPath },
      { fetch: tracker.fetch, now: () => T0 }
    );
    const record = {
      schema: 1 as const,
      key: holdKey(held()),
      digest: held().digest,
      releaseVersion: held().version,
      reason: held().reason,
      ring: held().at,
      raisedAt: T0,
      attempts: 0,
    };
    await filer.file(record);
    await filer.file(record);
    return tracker.issues.length === 1;
  }

  it('a filer that skips the search for its key files two items (red); the real filer files one (green)', async () => {
    await pair(
      sabotagedFiler({
        file: 'holdFiler.ts',
        find: 'const existing = await findExisting(token, holdMarker(record.key));',
        replace: 'const existing = undefined;',
      }),
      realFiler,
      oneItem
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

describe('the tracker search and the labels', () => {
  async function recordOf() {
    return {
      schema: 1 as const,
      key: holdKey(held()),
      digest: held().digest,
      releaseVersion: held().version,
      reason: held().reason,
      ring: held().at,
      raisedAt: T0,
      attempts: 0,
    };
  }

  async function filerOn(mod: FilerModule) {
    const root = await dir();
    const keyPath = await writeAppKey(root);
    const tracker = fakeTracker('1', realFiler.TRACKER_REPO);
    const filer = mod.createGitHubAppHoldFiler(
      { appId: '1', installationId: '2', keyPath },
      { fetch: tracker.fetch, now: () => T0 }
    );
    return { tracker, filer };
  }

  /** The item was filed and then closed: the next filing must find it and file nothing. */
  async function closedItemFound(mod: FilerModule): Promise<boolean> {
    const { tracker, filer } = await filerOn(mod);
    await filer.file(await recordOf());
    (tracker.issues[0] as { state: string }).state = 'closed';
    await filer.file(await recordOf());
    return tracker.issues.length === 1;
  }

  it('a search for open items only files a closed incident again (red); the real search reads all (green)', async () => {
    await pair(
      sabotagedFiler({
        file: 'holdFiler.ts',
        find: '&state=all&',
        replace: '&state=open&',
      }),
      realFiler,
      closedItemFound
    );
  });

  /** A tracker with no `incident` label, which refuses an item naming a label that does not exist. */
  async function labelMadeFirst(mod: FilerModule): Promise<boolean> {
    const { tracker, filer } = await filerOn(mod);
    const filed = await filer.file(await recordOf()).then(
      () => true,
      () => false
    );
    return filed && tracker.labels.has('incident') && tracker.issues.length === 1;
  }

  it('a filer that leaves the label to the tracker cannot file (red); the real filer makes it first (green)', async () => {
    await pair(
      sabotagedFiler({
        file: 'holdFiler.ts',
        find: 'await ensureLabels(token);',
        replace: '',
      }),
      realFiler,
      labelMadeFirst
    );
  });
});
