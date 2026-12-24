// Ordinary pictures under picture-check trouble. The picture check has three
// states the upload path must survive: it answers clean, it never answers
// (slow), or it errors. In each, an ordinary picture of every kind a newsroom
// uploads is never refused: a clean answer stores it, and a slow or failing
// answer holds it, so the author's upload is accepted and not lost. A held
// picture is stored once the check answers clean again, with nobody acting.
import { pngBytes, JPEG_BYTES, GIF_BYTES, WEBP_BYTES } from '../helpers/real-images.mjs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeStorageBase } from '../helpers/fake-storage-base.mjs';
import {
  FakeWrappedAdapter,
  makeLoadWrappedAdapterClass,
} from '../helpers/fake-wrapped-adapter.mjs';

const require = createRequire(import.meta.url);
const { defineScanningStorageAdapter } = require('../../src/scanning-storage.js') as {
  defineScanningStorageAdapter: (base: unknown, deps: unknown) => AdapterClass;
};
const { FakeVerdictClient } = require('../../src/verdict-client.js') as {
  FakeVerdictClient: new () => VerdictClient;
};
const { SafetyPolicy } = require('../../src/policy.js') as { SafetyPolicy: new () => unknown };
const { createPdqKnownMaterialCheck } = require('../../src/checks.js') as {
  createPdqKnownMaterialCheck: (client: VerdictClient, options: CheckOptions) => unknown;
};
const { digestBytes } = require('../../src/pdq.js') as { digestBytes: (bytes: Buffer) => string };
const GhostErrors: unknown = require('@tryghost/errors');

// The shapes of the decorator and its fakes that this suite reads.
interface VerdictClient {
  getVerdict(key: { hash: string }): Promise<unknown>;
}
interface CheckOptions {
  computeVerdictKey: (buffer: Buffer) => Promise<{ hash: string }>;
  computeDigest: (bytes: Buffer) => string;
  timeoutMs: number;
}
interface WrappedFake {
  savedRaw: Array<{ buffer: Buffer; targetPath: string }>;
}
interface Adapter {
  saveRaw(bytes: Buffer, targetPath: string): Promise<string>;
  readonly wrapped: WrappedFake;
  readonly hold: { isPending(digest: string): boolean };
}
interface AdapterClass {
  new (options: Record<string, unknown>): Adapter;
}
interface OrdinaryPicture {
  kind: string;
  bytes: Buffer;
  ext: string;
}

// The fakes are keyed by content digest, as in the other unit suites.
const keyByDigest = async (buffer: Buffer): Promise<{ hash: string }> => ({
  hash: createHash('sha256').update(buffer).digest('hex'),
});

// Ordinary pictures: phone-sized and large PNG, JPEG, GIF and WebP. Each is a
// valid file for the image gate, and two PNGs differ in pixels so they are
// two different uploads.
const ORDINARY_PICTURES: OrdinaryPicture[] = [
  { kind: 'png, small', bytes: pngBytes('phone-screenshot', 8), ext: 'png' },
  { kind: 'png, large', bytes: pngBytes('press-picture', 64), ext: 'png' },
  { kind: 'jpeg', bytes: JPEG_BYTES, ext: 'jpg' },
  { kind: 'gif', bytes: GIF_BYTES, ext: 'gif' },
  { kind: 'webp', bytes: WEBP_BYTES, ext: 'webp' },
];

const SILENT_LOGGER = { error: (): void => {} };
const RETRY_MS = 20;
const SLOW_TIMEOUT_MS = 10;

let tmpDir: string;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ordinary-pictures-'));
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

// A verdict client that answers by `behave(key)`: a promise of a verdict, a
// promise that never settles (slow), or a rejection (error).
function buildAdapter(verdictClient: VerdictClient, { timeoutMs = 2000 } = {}): Adapter {
  const Adapter = defineScanningStorageAdapter(FakeStorageBase, {
    loadWrappedAdapterClass: makeLoadWrappedAdapterClass({ FakeAdapter: FakeWrappedAdapter }),
    GhostErrors,
  });
  return new Adapter({
    wraps: 'FakeAdapter',
    wrappedConfig: { storagePath: 'wrapped' },
    quarantinePath: path.join(tmpDir, 'quarantine'),
    checks: [
      createPdqKnownMaterialCheck(verdictClient, {
        computeVerdictKey: keyByDigest,
        computeDigest: digestBytes,
        timeoutMs,
      }),
    ],
    policy: new SafetyPolicy(),
    computeDigest: digestBytes,
    holdRetryMs: RETRY_MS,
    holdLogger: SILENT_LOGGER,
  });
}

const slowClient = (): VerdictClient => ({ getVerdict: () => new Promise<unknown>(() => {}) });
const failingClient = (): VerdictClient => ({
  getVerdict: async () => {
    throw new Error('picture check unreachable');
  },
});

describe('ordinary pictures while the picture check answers clean', () => {
  it.each(ORDINARY_PICTURES)('stores a $kind picture and refuses none', async ({ bytes, ext }) => {
    const adapter = buildAdapter(new FakeVerdictClient());
    const url = await adapter.saveRaw(bytes, `2026/12/ordinary.${ext}`);
    expect(url).toMatch(new RegExp(`\\.${ext}$`));
    expect(adapter.wrapped.savedRaw).toHaveLength(1);
    expect(adapter.hold.isPending(digestBytes(bytes))).toBe(false);
  });
});

describe('ordinary pictures while the picture check is slow', () => {
  it.each(ORDINARY_PICTURES)(
    'accepts a $kind picture and holds it, refusing none',
    async ({ bytes, ext }) => {
      const adapter = buildAdapter(slowClient(), { timeoutMs: SLOW_TIMEOUT_MS });
      const url = await adapter.saveRaw(bytes, `2026/12/slow.${ext}`);
      expect(url).toMatch(new RegExp(`slow\\.${ext}$`));
      expect(adapter.wrapped.savedRaw).toEqual([]);
      expect(adapter.hold.isPending(digestBytes(bytes))).toBe(true);
    }
  );
});

describe('ordinary pictures while the picture check errors', () => {
  it.each(ORDINARY_PICTURES)(
    'accepts a $kind picture and holds it, refusing none',
    async ({ bytes, ext }) => {
      const adapter = buildAdapter(failingClient());
      const url = await adapter.saveRaw(bytes, `2026/12/failing.${ext}`);
      expect(url).toMatch(new RegExp(`failing\\.${ext}$`));
      expect(adapter.wrapped.savedRaw).toEqual([]);
      expect(adapter.hold.isPending(digestBytes(bytes))).toBe(true);
    }
  );
});

describe('a held ordinary picture after the picture check recovers', () => {
  it.each(ORDINARY_PICTURES)(
    'stores a held $kind picture once the check answers clean',
    async ({ bytes, ext }) => {
      let up = false;
      const clean = new FakeVerdictClient();
      const flaky: VerdictClient = {
        getVerdict: (key) => (up ? clean.getVerdict(key) : Promise.reject(new Error('down'))),
      };
      const adapter = buildAdapter(flaky);
      await adapter.saveRaw(bytes, `2026/12/recover.${ext}`);
      expect(adapter.wrapped.savedRaw).toEqual([]);

      up = true;
      await vi.waitFor(() => expect(adapter.wrapped.savedRaw).toHaveLength(1), {
        timeout: 5000,
        interval: 10,
      });
      expect(adapter.hold.isPending(digestBytes(bytes))).toBe(false);
    }
  );
});
