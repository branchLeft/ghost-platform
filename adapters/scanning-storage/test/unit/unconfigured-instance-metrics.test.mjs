// An instance built without a verdict source refuses every upload and tree
// with a typed 503, and says so in the metrics when a metrics registry is
// given. The metrics branches of that refusal are pinned here.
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
const { defineScanningStorageAdapter } = require('../../src/scanning-storage.js');
const { FakeVerdictClient } = require('../../src/verdict-client.js');
const { SafetyPolicy } = require('../../src/policy.js');
const { createPdqKnownMaterialCheck } = require('../../src/checks.js');
const { digestBytes } = require('../../src/pdq.js');
const { ScannerMetrics } = require('../../src/metrics.js');
const GhostErrors = require('@tryghost/errors');

const SILENT_LOGGER = { error() {}, warn() {}, info() {}, debug() {} };

let tmpDir;
let themeDir;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'unconfigured-metrics-test-'));
  themeDir = path.join(tmpDir, 'theme');
  await fs.mkdir(themeDir, { recursive: true });
  await fs.writeFile(path.join(themeDir, 'default.hbs'), '{{{body}}}');
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

function decorator({ metrics } = {}) {
  const Adapter = defineScanningStorageAdapter(FakeStorageBase, {
    loadWrappedAdapterClass: makeLoadWrappedAdapterClass({ FakeAdapter: FakeWrappedAdapter }),
    GhostErrors,
  });
  return new Adapter({
    wraps: 'FakeAdapter',
    wrappedConfig: { storagePath: 'wrapped' },
    quarantinePath: path.join(tmpDir, 'quarantine'),
    checks: [
      createPdqKnownMaterialCheck(new FakeVerdictClient({}), {
        computeVerdictKey: (digest) => digest,
        computeDigest: digestBytes,
      }),
    ],
    policy: new SafetyPolicy(),
    computeDigest: digestBytes,
    refuseUploadsReason: 'SCANNER_UNCONFIGURED',
    holdRetryMs: 20,
    holdLogger: SILENT_LOGGER,
    metrics,
  });
}

describe('an instance with no verdict source, and a metrics registry', () => {
  it('counts itself as an unconfigured instance at start', () => {
    const metrics = new ScannerMetrics({ tenant: 'TENANT_PLACEHOLDER' });
    decorator({ metrics });
    expect(metrics.unconfiguredInstances).toBe(1);
  });

  it('records each refused tree as an unconfigured refusal before it throws', async () => {
    const metrics = new ScannerMetrics({ tenant: 'TENANT_PLACEHOLDER' });
    const spy = vi.spyOn(metrics, 'recordRefusal');
    const adapter = decorator({ metrics });
    const err = await adapter.screenTree(themeDir).catch((e) => e);
    expect(err).toBeInstanceOf(GhostErrors.MaintenanceError);
    expect(spy).toHaveBeenCalledWith('unconfigured');
  });

  it('starts without a metrics registry and still refuses the tree', async () => {
    const adapter = decorator();
    const err = await adapter.screenTree(themeDir).catch((e) => e);
    expect(err).toBeInstanceOf(GhostErrors.MaintenanceError);
  });
});
