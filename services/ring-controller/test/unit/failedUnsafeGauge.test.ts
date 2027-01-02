import { mkdir, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeTempDir } from '../../src/atomicFile.js';
import { createApplyLock } from '../../src/applyLock.js';
import { BumpStateMachine, type BumpDependencies, type StepResult } from '../../src/bumpStateMachine.js';
import {
  FAILED_UNSAFE_FIRST_SEEN_METRIC,
  FAILED_UNSAFE_GAUGE_FILE_NAME,
  FailedUnsafeGaugeConfigError,
  clearFailedUnsafe,
  markFailedUnsafe,
  withFailedUnsafeGauge,
} from '../../src/failedUnsafeGauge.js';
import { removeAll } from './helpers/chainFixtures.js';
import { fakeClock } from './helpers/holdFixtures.js';

const dirs: string[] = [];
afterEach(async () => {
  await removeAll(dirs);
});

async function setup() {
  const root = await makeTempDir('ring-controller-failed-unsafe-');
  dirs.push(root);
  const gaugeDir = join(root, 'gauge');
  await mkdir(gaugeDir);
  const gauge = () => readFile(join(gaugeDir, FAILED_UNSAFE_GAUGE_FILE_NAME), 'utf8');
  return { gaugeDir, gauge };
}

const T0 = Date.parse('2027-01-02T12:00:00.000Z');

describe('markFailedUnsafe writes the gauge for its ring only', () => {
  it('raises the series and records the first-seen time in Unix seconds', async () => {
    const { gaugeDir, gauge } = await setup();
    await markFailedUnsafe(gaugeDir, 'preflight', T0);
    const text = await gauge();
    expect(text).toContain('ring_controller_tenant_failed_unsafe{ring="preflight"} 1');
    expect(text).toContain(`${FAILED_UNSAFE_FIRST_SEEN_METRIC}{ring="preflight"} ${T0 / 1000}`);
  });

  it('gives a later failure at the same ring its own time, so it gets its own page window', async () => {
    const { gaugeDir, gauge } = await setup();
    await markFailedUnsafe(gaugeDir, 'preflight', T0);
    await markFailedUnsafe(gaugeDir, 'preflight', T0 + 3 * 3_600_000);
    expect(await gauge()).toContain(
      `${FAILED_UNSAFE_FIRST_SEEN_METRIC}{ring="preflight"} ${(T0 + 3 * 3_600_000) / 1000}`
    );
  });

  it('clears both series once the condition has resolved, leaving headers that still parse', async () => {
    const { gaugeDir, gauge } = await setup();
    await markFailedUnsafe(gaugeDir, 'preflight', T0);
    await clearFailedUnsafe(gaugeDir);
    const text = await gauge();
    expect(text).not.toMatch(/^ring_controller_tenant_failed_unsafe[{ ]/m);
    expect(text).toContain('# TYPE ring_controller_tenant_failed_unsafe gauge');
  });

  it('refuses a ring label that is not a plain name, so no free text reaches a label', async () => {
    const { gaugeDir } = await setup();
    await expect(markFailedUnsafe(gaugeDir, 'pre"flight', T0)).rejects.toBeInstanceOf(
      FailedUnsafeGaugeConfigError
    );
  });
});

describe('withFailedUnsafeGauge raises the gauge before the one page', () => {
  it('has the gauge on disk when page() runs, then calls page exactly once with its arguments', async () => {
    const { gaugeDir, gauge } = await setup();
    let seenAtPage = '';
    const inner = vi.fn(async () => {
      seenAtPage = await gauge();
    });
    const page = withFailedUnsafeGauge(inner, { gaugeDir, ring: 'preflight', clock: fakeClock(T0) });
    await page('verify failed', 'bump-1:verify failed');
    expect(inner).toHaveBeenCalledTimes(1);
    expect(inner).toHaveBeenCalledWith('verify failed', 'bump-1:verify failed');
    expect(seenAtPage).toContain('ring_controller_tenant_failed_unsafe{ring="preflight"} 1');
  });

  it('still sends the page when the gauge cannot be written, then reports the gauge error', async () => {
    const { gaugeDir } = await setup();
    const inner = vi.fn(async () => undefined);
    const page = withFailedUnsafeGauge(inner, {
      gaugeDir,
      ring: 'pre"flight',
      clock: fakeClock(T0),
    });
    await expect(page('x', 'y')).rejects.toBeInstanceOf(FailedUnsafeGaugeConfigError);
    expect(inner).toHaveBeenCalledTimes(1);
  });
});

describe('a clean revert raises no gauge', () => {
  it('a bump that reverts never calls page, so the gauge directory stays empty', async () => {
    const { gaugeDir } = await setup();
    const ok: StepResult = { ok: true };
    const page = vi.fn(async () => undefined);
    const wrapped = withFailedUnsafeGauge(page, { gaugeDir, ring: 'preflight', clock: fakeClock(T0) });
    const deps: BumpDependencies = {
      backup: vi.fn(async () => ok),
      apply: vi.fn(async () => ok),
      awaitApplySettled: vi.fn(async () => ok),
      verify: vi.fn(async () => ({ ok: false, reason: 'never answered 200' })),
      revertTraffic: vi.fn(async () => ok),
      stopColour: vi.fn(async () => undefined),
      page: wrapped,
    };
    const state = await new BumpStateMachine(deps, createApplyLock(), { bumpId: 'test-bump' }).run();
    expect(state).toBe('reverted');
    expect(page).not.toHaveBeenCalled();
    expect(await readdir(gaugeDir)).toEqual([]);
  });
});
