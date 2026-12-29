import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCollectorRuntime } from '../../src/collectorLoop.js';
import { createSubmittedTracker } from '../../src/dedupe.js';
import { createDrainClient } from '../../src/drainClient.js';
import { createHealthState } from '../../src/health.js';
import { createLastDrainRecorder } from '../../src/lastDrain.js';
import { createLogger } from '../../src/log.js';
import { FakeShimServer } from '../helpers/fakeShimServer.js';
import { createFakeTargetStore } from '../helpers/fakeTargetStore.js';
import { DRAIN_TOKEN, countingThrottle, fakeClient, until } from '../helpers/loopHarness.js';

// A drain poll that returns nothing still drained: the look reads the time of
// the last such poll from the file, so an idle collector shows a fresh drain.

describe('collector loop -- the last drain is written down', () => {
  let shim: FakeShimServer;
  let baseUrl: string;
  let stateDir: string;
  let lastDrainPath: string;

  beforeEach(async () => {
    shim = new FakeShimServer(DRAIN_TOKEN, { leaseMs: 300 });
    stateDir = mkdtempSync(join(tmpdir(), 'collector-last-drain-'));
    lastDrainPath = join(stateDir, 'last-drain.json');
    baseUrl = await shim.listen();
  });

  afterEach(async () => {
    await shim.close();
    rmSync(stateDir, { recursive: true, force: true });
  });

  it('LAST-DRAIN: an empty drain poll writes its time to the file, and nothing else', async () => {
    const before = Date.now();
    const writeErrors: Error[] = [];
    const runtime = createCollectorRuntime({
      store: createFakeTargetStore([{ id: 'tenant-a', baseUrl, route: 'mx1' }]),
      drainClient: createDrainClient({ drainToken: DRAIN_TOKEN, drainTimeoutMs: 5000 }),
      deliveryClient: fakeClient(),
      throttle: countingThrottle(),
      dedupe: createSubmittedTracker(60_000, Date.now, {
        statePath: join(stateDir, 'submitted.json'),
      }),
      lastDrain: createLastDrainRecorder(lastDrainPath, (error) => writeErrors.push(error)),
      health: createHealthState(),
      log: createLogger(() => {}),
      descriptorRefreshMs: 50,
      drainRetryBackoffMs: 50,
      emptyPollBackoffMs: 20,
    });
    runtime.start();
    try {
      await until(() => {
        try {
          readFileSync(lastDrainPath, 'utf8');
          return true;
        } catch {
          return false;
        }
      }, 'the last drain was written');
    } finally {
      await runtime.stop();
    }

    expect(writeErrors, 'the file was written without error').toEqual([]);
    const written = JSON.parse(readFileSync(lastDrainPath, 'utf8')) as { lastDrainAt: string };
    expect(Object.keys(written)).toEqual(['lastDrainAt']);
    const at = Date.parse(written.lastDrainAt);
    expect(at, 'the time is an ISO time after the collector started').toBeGreaterThanOrEqual(
      before,
    );
    expect(at).toBeLessThanOrEqual(Date.now());
  });
});
