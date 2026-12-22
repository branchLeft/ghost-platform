// screenTree(): the decorator screens a whole directory tree on the same terms as
// an upload. Nothing in the repository calls it yet; the portal's theme screening
// that will call it is not built, and today themes are refused at the edge.
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeStorageBase } from '../helpers/fake-storage-base.mjs';
import {
  FakeWrappedAdapter,
  makeLoadWrappedAdapterClass,
} from '../helpers/fake-wrapped-adapter.mjs';

const require = createRequire(import.meta.url);
const SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src');

// The entry file (required below) requires `ghost-storage-base`, which only Ghost's
// own image carries, and resolves the wrapped adapter by name from its own directory.
// Both are answered here by the doubles the rest of this suite uses, for the life of
// this file, as entry-verdict-source.test.mjs does. Nothing else is stubbed.
const NodeModule = require('node:module');
const originalLoad = NodeModule._load;
const WRAPPED_PATH = path.join(SRC_DIR, 'FakeAdapter');
NodeModule._load = function patchedLoad(request, ...rest) {
  if (request === 'ghost-storage-base') {
    return { StorageBase: FakeStorageBase };
  }
  if (request === WRAPPED_PATH) {
    return FakeWrappedAdapter;
  }
  return originalLoad.call(this, request, ...rest);
};
afterAll(() => {
  NodeModule._load = originalLoad;
});

const { defineScanningStorageAdapter } = require('../../src/scanning-storage.js');
const { FakeVerdictClient } = require('../../src/verdict-client.js');
const { SafetyPolicy } = require('../../src/policy.js');
const { createPdqKnownMaterialCheck } = require('../../src/checks.js');
// These tests ask fakes keyed by the content digest, so the verdict key is the
// digest here; the perceptual hash is tested in pdq.test.ts.
const keyByDigest = async (buffer) => ({
  hash: require('node:crypto').createHash('sha256').update(buffer).digest('hex'),
});
const { digestBytes } = require('../../src/pdq.js');
const { sealRefusal } = require('../../src/quarantine.js');
const GhostErrors = require('@tryghost/errors');
const EntryAdapter = require('../../src/ScanningStorageAdapter.js');

const CLEAN_BYTES = Buffer.from('clean-image-bytes');
const BAD_BYTES = Buffer.from('known-bad-image-bytes');
const BAD_DIGEST = digestBytes(BAD_BYTES);
const SILENT_LOGGER = { error: () => {} };

let tmpDir;
let themeDir;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'screen-tree-test-'));
  themeDir = path.join(tmpDir, 'theme');
  await fs.mkdir(path.join(themeDir, 'assets', 'images'), { recursive: true });
  await fs.writeFile(path.join(themeDir, 'default.hbs'), '{{{body}}}');
  await fs.writeFile(path.join(themeDir, 'assets', 'images', 'logo.png'), CLEAN_BYTES);
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

function decorator({
  refuse = new Map(),
  unavailable = [],
  refuseUploadsReason,
  verdictClient = new FakeVerdictClient({ refuse, unavailable }),
  treeMaxEntries,
  treeDeadlineMs,
} = {}) {
  const Adapter = defineScanningStorageAdapter(FakeStorageBase, {
    loadWrappedAdapterClass: makeLoadWrappedAdapterClass({ FakeAdapter: FakeWrappedAdapter }),
    GhostErrors,
  });
  return new Adapter({
    treeMaxEntries,
    treeDeadlineMs,
    wraps: 'FakeAdapter',
    wrappedConfig: { storagePath: 'wrapped' },
    quarantinePath: path.join(tmpDir, 'quarantine'),
    checks: [
      createPdqKnownMaterialCheck(verdictClient, {
        computeVerdictKey: keyByDigest,
        computeDigest: digestBytes,
      }),
    ],
    policy: new SafetyPolicy(),
    computeDigest: digestBytes,
    refuseUploadsReason,
    holdRetryMs: 20,
    holdLogger: SILENT_LOGGER,
  });
}

async function quarantineListing() {
  return fs.readdir(path.join(tmpDir, 'quarantine')).catch(() => []);
}

describe('the decorator screens a directory tree on the same terms as an upload', () => {
  it('declines a tree with a typed 503 before reading anything when there is no verdict source', async () => {
    const adapter = decorator({ refuseUploadsReason: 'SCANNER_UNCONFIGURED' });
    const err = await adapter.screenTree(path.join(tmpDir, 'no-such-dir')).catch((e) => e);
    expect(err).toBeInstanceOf(GhostErrors.MaintenanceError);
    expect(err.statusCode).toBe(503);
    expect(await quarantineListing()).toEqual([]);
    expect(adapter.wrapped.saved).toEqual([]);
    expect(adapter.wrapped.savedRaw).toEqual([]);
  });

  it('returns for a tree whose every file is clean, and writes nothing to the wrapped adapter', async () => {
    const adapter = decorator();
    await expect(adapter.screenTree(themeDir)).resolves.toBeUndefined();
    expect(adapter.wrapped.saved).toEqual([]);
    expect(adapter.wrapped.savedRaw).toEqual([]);
  });

  it('refuses the whole tree with a 415 when a nested file matches, and seals that file', async () => {
    await fs.mkdir(path.join(themeDir, 'assets', 'deep'), { recursive: true });
    await fs.writeFile(path.join(themeDir, 'assets', 'deep', 'banner.png'), BAD_BYTES);
    const adapter = decorator({
      refuse: new Map([[BAD_DIGEST, { classification: 'csam', matchType: 'exact' }]]),
    });
    const err = await adapter.screenTree(themeDir).catch((e) => e);
    expect(err).toBeInstanceOf(GhostErrors.UnsupportedMediaTypeError);
    expect(err.statusCode).toBe(415);
    expect(err.context).not.toMatch(/csam/);
    const sealed = await quarantineListing();
    expect(sealed).toContain(BAD_DIGEST);
    expect(adapter.wrapped.savedRaw).toEqual([]);
  });

  it('screens a file that is not named like an image', async () => {
    await fs.writeFile(path.join(themeDir, 'assets', 'notes.txt'), BAD_BYTES);
    const adapter = decorator({
      refuse: new Map([
        [BAD_DIGEST, { classification: 'harmful-abusive-material', matchType: 'exact' }],
      ]),
    });
    await expect(adapter.screenTree(themeDir)).rejects.toMatchObject({ statusCode: 415 });
  });

  it('refuses bytes another feature already sealed, whatever the verdict now says', async () => {
    const adapter = decorator();
    await fs.writeFile(path.join(themeDir, 'assets', 'sealed.png'), BAD_BYTES);
    await sealRefusal(
      path.join(tmpDir, 'quarantine'),
      BAD_DIGEST,
      BAD_BYTES,
      { classification: 'harmful-abusive-material', matchType: 'exact', evidence: BAD_DIGEST },
      digestBytes
    );
    await expect(adapter.screenTree(themeDir)).rejects.toMatchObject({ statusCode: 415 });
  });

  it('declines with a 503 and keeps nothing when a verdict is unavailable', async () => {
    const unclearedDigest = digestBytes(CLEAN_BYTES);
    const adapter = decorator({ unavailable: [unclearedDigest] });
    const err = await adapter.screenTree(themeDir).catch((e) => e);
    expect(err).toBeInstanceOf(GhostErrors.MaintenanceError);
    expect(err.statusCode).toBe(503);
    expect(err.message).toMatch(/not answered/);
    expect(await quarantineListing()).toEqual([]);
    expect(adapter.hold.isPending(unclearedDigest)).toBe(false);
  });

  it('declines a tree holding a symbolic link, which a copy would follow', async () => {
    await fs.symlink('/etc/hostname', path.join(themeDir, 'assets', 'link.png'));
    const adapter = decorator();
    const err = await adapter.screenTree(themeDir).catch((e) => e);
    expect(err).toBeInstanceOf(GhostErrors.UnsupportedMediaTypeError);
    expect(err.statusCode).toBe(415);
  });

  it('declines a tree with more entries than the cap, before reading or asking anything', async () => {
    const asked = [];
    const verdictClient = {
      getVerdict: async (digest) => {
        asked.push(digest);
        return { classification: 'no-known-match', source: 'test' };
      },
    };
    // The beforeEach tree has 2 directories and 2 files: 4 entries.
    const capped = decorator({ verdictClient, treeMaxEntries: 3 });
    const err = await capped.screenTree(themeDir).catch((e) => e);
    expect(err).toBeInstanceOf(GhostErrors.UnsupportedMediaTypeError);
    expect(err.statusCode).toBe(415);
    expect(asked).toEqual([]);

    const roomy = decorator({ verdictClient, treeMaxEntries: 4 });
    await expect(roomy.screenTree(themeDir)).resolves.toBeUndefined();
    expect(asked).toHaveLength(2);
  });

  it('declines a tree whose verdicts run past the whole-tree deadline, and keeps nothing', async () => {
    for (let i = 0; i < 12; i += 1) {
      await fs.writeFile(path.join(themeDir, `extra-${i}.txt`), `extra-${i}`);
    }
    const slow = {
      getVerdict: async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return { classification: 'no-known-match', source: 'slow' };
      },
    };
    const adapter = decorator({ verdictClient: slow, treeDeadlineMs: 60 });
    const err = await adapter.screenTree(themeDir).catch((e) => e);
    expect(err).toBeInstanceOf(GhostErrors.MaintenanceError);
    expect(err.statusCode).toBe(503);
    expect(err.message).toMatch(/not answered/);
    expect(await quarantineListing()).toEqual([]);

    const patient = decorator({ verdictClient: slow, treeDeadlineMs: 60_000 });
    await expect(patient.screenTree(themeDir)).resolves.toBeUndefined();
  });

  it('reads both bounds from config, falling back to its defaults for anything unusable', () => {
    expect(decorator().treeMaxEntries).toBe(5000);
    expect(decorator().treeDeadlineMs).toBe(30000);
    expect(decorator({ treeMaxEntries: '7', treeDeadlineMs: '900' }).treeMaxEntries).toBe(7);
    expect(decorator({ treeMaxEntries: '7', treeDeadlineMs: '900' }).treeDeadlineMs).toBe(900);
    expect(decorator({ treeMaxEntries: 'many', treeDeadlineMs: -1 }).treeMaxEntries).toBe(5000);
    expect(decorator({ treeMaxEntries: 'many', treeDeadlineMs: -1 }).treeDeadlineMs).toBe(30000);
  });

  it.each([undefined, null, '', 42])('declines a root that is not a path (%j)', async (root) => {
    const adapter = decorator();
    await expect(adapter.screenTree(root)).rejects.toMatchObject({ statusCode: 415 });
  });
});

describe('the entry file wires screenTree to the same verdict source as an upload', () => {
  function entry(extra = {}) {
    return new EntryAdapter({
      wraps: 'FakeAdapter',
      wrappedConfig: { storagePath: 'wrapped' },
      quarantinePath: path.join(tmpDir, 'quarantine'),
      holdLogger: SILENT_LOGGER,
      ...extra,
    });
  }

  it('declines a theme tree with the default config, as it declines an upload', async () => {
    const adapter = entry();
    const treeErr = await adapter.screenTree(themeDir).catch((e) => e);
    const uploadErr = await adapter
      .save({ name: 'a.png', path: path.join(themeDir, 'assets', 'images', 'logo.png') })
      .catch((e) => e);
    expect(treeErr.statusCode).toBe(503);
    expect(treeErr.message).toBe(uploadErr.message);
    expect(treeErr.context).toBe(uploadErr.context);
    expect(treeErr.message).toMatch(/not configured/);
  });

  it('declines a typo of the verdict source value too', async () => {
    const adapter = entry({ verdictSource: 'In-Process-Fake' });
    await expect(adapter.screenTree(themeDir)).rejects.toMatchObject({ statusCode: 503 });
  });

  it('screens a tree against the seeded refusals once the fake is selected outright', async () => {
    await fs.writeFile(path.join(themeDir, 'assets', 'banner.png'), BAD_BYTES);
    const adapter = entry({
      verdictSource: 'in-process-fake',
      refuse: { [BAD_DIGEST]: { classification: 'harmful-abusive-material', matchType: 'exact' } },
    });
    await expect(adapter.screenTree(themeDir)).rejects.toMatchObject({ statusCode: 415 });
  });
});
