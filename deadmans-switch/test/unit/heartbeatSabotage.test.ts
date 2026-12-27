/**
 * Sabotage pairs for the dead-man's switch gates. Each mutation breaks one
 * line of a throwaway copy of `src/heartbeat.ts`, asserts the property FAILS
 * on that copy, then asserts it HOLDS on the real module. A property that
 * held on both would prove nothing about the line.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';
import * as real from '../../src/heartbeat.js';

const srcFile = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'heartbeat.ts');
const scratch: string[] = [];

afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

interface Mutation {
  find: string;
  replace: string;
}

/** Imports a copy of `src/heartbeat.ts` with each mutation applied, throwing if one is a no-op. */
async function sabotaged(mutations: Mutation[]): Promise<typeof real> {
  let source = readFileSync(srcFile, 'utf-8');
  for (const { find, replace } of mutations) {
    if (!source.includes(find)) throw new Error(`sabotage target not found: ${find}`);
    source = source.replace(find, () => replace);
  }
  const dir = mkdtempSync(join(tmpdir(), 'heartbeat-sabotage-'));
  scratch.push(dir);
  const file = join(dir, 'heartbeat.ts');
  writeFileSync(file, source);
  return (await import(/* @vite-ignore */ file)) as typeof real;
}

const silentLogger = () => ({ warn() {} });

/** The empty-list gate: without it, an empty target list counts as everything reported. */
const skipEmptyGate: Mutation = {
  find: 'if (expected.length === 0) {',
  replace: 'if (false) {',
};

/** The every-target gate: with `some`, one target reporting is enough to ping. */
const anyTargetSuffices: Mutation = {
  find: 'expected.every((id) =>',
  replace: 'expected.some((id) =>',
};

const URL_ = 'https://heartbeat.example/ping';

async function pingsOnEmptyList(mod: typeof real): Promise<boolean> {
  const fetchImpl = vi.fn().mockResolvedValue({ ok: true, status: 200 });
  const switch_ = mod.createDeadMansSwitch({
    url: URL_,
    log: silentLogger(),
    fetchImpl,
    getExpectedTargetIds: () => [],
    minIntervalMs: 0,
  });
  switch_.onCycleComplete('tenant-a');
  await new Promise((r) => setTimeout(r, 50));
  return fetchImpl.mock.calls.length > 0;
}

async function pingsWhileTargetWedged(mod: typeof real): Promise<boolean> {
  const fetchImpl = vi.fn().mockResolvedValue({ ok: true, status: 200 });
  const switch_ = mod.createDeadMansSwitch({
    url: URL_,
    log: silentLogger(),
    fetchImpl,
    getExpectedTargetIds: () => ['tenant-a', 'tenant-b'],
    minIntervalMs: 0,
  });
  switch_.onCycleComplete('tenant-a');
  switch_.onCycleComplete('tenant-b');
  await new Promise((r) => setTimeout(r, 50));
  const before = fetchImpl.mock.calls.length;
  for (let i = 0; i < 5; i += 1) switch_.onCycleComplete('tenant-a');
  await new Promise((r) => setTimeout(r, 50));
  return fetchImpl.mock.calls.length > before;
}

describe('dead-man switch gates: source-mutation sabotage', () => {
  it('the empty-list gate: without it an empty target list pings', async () => {
    expect(await pingsOnEmptyList(await sabotaged([skipEmptyGate]))).toBe(true);
    expect(await pingsOnEmptyList(real)).toBe(false);
  });

  it('the every-target gate: with one target reporting, a wedged second target still pings', async () => {
    expect(await pingsWhileTargetWedged(await sabotaged([anyTargetSuffices]))).toBe(true);
    expect(await pingsWhileTargetWedged(real)).toBe(false);
  });
});
