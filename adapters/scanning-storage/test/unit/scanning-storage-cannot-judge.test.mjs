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
import { texturedPng, twoPagePicture, withAnimationControl } from '../helpers/pictures';

const require = createRequire(import.meta.url);
const { defineScanningStorageAdapter } = require('../../src/scanning-storage.js');
const { FakeVerdictClient } = require('../../src/verdict-client.js');
const { SafetyPolicy } = require('../../src/policy.js');
const { createPdqKnownMaterialCheck } = require('../../src/checks.js');
const { digestBytes, pdqHashOfImage } = require('../../src/pdq.js');
const GhostErrors = require('@tryghost/errors');

let tmpDir;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'scanning-cannot-judge-test-'));
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

// The real perceptual key, so the path under test is the production one. The
// verdict source is empty: nothing is a known match.
function buildAdapter({ feature = 'images' } = {}) {
  const Adapter = defineScanningStorageAdapter(FakeStorageBase, {
    loadWrappedAdapterClass: makeLoadWrappedAdapterClass({ FakeAdapter: FakeWrappedAdapter }),
    GhostErrors,
  });
  const verdictClient = new FakeVerdictClient({ refuse: new Map() });
  const refusals = [];
  const metrics = {
    recordRefusal: (reason) => refusals.push(reason),
    recordVerdict: () => {},
    recordVerdictError: () => {},
    observeVerdictSeconds: () => {},
    recordUnconfiguredInstance: () => {},
    addHeldSource: () => {},
  };
  const computeDigest = vi.fn(digestBytes);
  const quarantinePath = path.join(tmpDir, 'quarantine');
  const instance = new Adapter({
    wraps: 'FakeAdapter',
    wrappedConfig: { storagePath: feature },
    quarantinePath,
    checks: [
      createPdqKnownMaterialCheck(verdictClient, {
        computeVerdictKey: pdqHashOfImage,
        computeDigest,
        metrics,
      }),
    ],
    policy: new SafetyPolicy(),
    computeDigest,
    metrics,
    holdRetryMs: 20,
    holdLogger: { error: () => {} },
  });
  return { instance, refusals, quarantinePath };
}

function storedCount(instance) {
  return instance.wrapped.savedRaw.length + instance.wrapped.saved.length;
}

async function quarantineEntries(quarantinePath) {
  return fs.readdir(quarantinePath).catch(() => []);
}

async function expectRefusedAsNotImage(promise) {
  const error = await promise.then(
    () => null,
    (caught) => caught
  );
  expect(error).toBeInstanceOf(GhostErrors.UnsupportedMediaTypeError);
  expect(error.statusCode).toBe(415);
  expect(error.message).toBe('NOT_IMAGE_REFUSED_MESSAGE_PLACEHOLDER');
}

describe('a media upload the check cannot judge whole', () => {
  it.each([
    ['a two-page GIF', () => twoPagePicture('gif')],
    ['a two-page WebP', () => twoPagePicture('webp')],
    ['a two-page TIFF', () => twoPagePicture('tiff')],
    ['an animated PNG', async () => withAnimationControl(await texturedPng(3))],
  ])('refuses %s with a 415, counts it, and stores nothing', async (_label, build) => {
    const { instance, refusals, quarantinePath } = buildAdapter();
    await expectRefusedAsNotImage(instance.saveRaw(await build(), '2026/12/upload.bin'));
    expect(refusals).toEqual(['cannot-judge']);
    expect(storedCount(instance)).toBe(0);
    expect(await quarantineEntries(quarantinePath)).toEqual([]);
  });

  it('answers a resize of it with NoContentError, so the reader is redirected to the original, and stores nothing', async () => {
    const { instance, refusals, quarantinePath } = buildAdapter();
    const error = await instance
      .saveRaw(await twoPagePicture('gif'), '/content/images/size/w600/2026/12/anim.gif')
      .then(
        () => null,
        (caught) => caught
      );
    expect(error).toBeInstanceOf(GhostErrors.NoContentError);
    expect(error.errorType).toBe('NoContentError');
    expect(refusals).toEqual(['cannot-judge']);
    expect(storedCount(instance)).toBe(0);
    expect(await quarantineEntries(quarantinePath)).toEqual([]);
  });

  it('control: a still picture is checked and stored as before', async () => {
    const { instance, refusals } = buildAdapter();
    await instance.saveRaw(await texturedPng(3), '2026/12/upload.png');
    expect(refusals).toEqual([]);
    expect(storedCount(instance)).toBe(1);
  });
});
