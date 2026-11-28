import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeTempDir } from '../../src/atomicFile.js';
import { assertGatesGreen } from '../../src/gates.js';
import {
  createRunGates,
  type GateSetRun,
  type GateSetRunnerConfig,
} from '../../src/releaseGates.js';
import { removeAll } from './helpers/chainFixtures.js';

const dirs: string[] = [];
afterEach(async () => {
  await removeAll(dirs);
});

const DIGEST = `sha256:${'a'.repeat(64)}`;
const HEX = 'a'.repeat(64);
const OTHER = `sha256:${'b'.repeat(64)}`;

async function temp(): Promise<string> {
  const dir = await makeTempDir('ring-controller-release-gates-');
  dirs.push(dir);
  return dir;
}

/** Writes a gate record the way gate-set's `run` names it, under `out`. */
async function writeRecord(out: string, digest: string, results: unknown): Promise<void> {
  await mkdir(out, { recursive: true });
  const hex = digest.slice('sha256:'.length);
  const body = { schema: 'branchleft-gate-report/1', digest, results };
  await writeFile(join(out, `gate-report-${hex}.json`), JSON.stringify(body));
}

const ALL_GREEN = [
  { name: 'overlay-check', ok: true },
  { name: 'smoke', ok: true },
  { name: 'node-env', ok: true },
];

interface Harness {
  config: GateSetRunnerConfig;
  calls: { script: string; args: readonly string[] }[];
}

async function harness(
  exitCode: number,
  before: (out: string) => Promise<void>,
  stderr = ''
): Promise<Harness> {
  const out = await temp();
  await before(out);
  const calls: Harness['calls'] = [];
  const run: GateSetRun = async (script, args) => {
    calls.push({ script, args });
    return { exitCode, stderr };
  };
  return {
    calls,
    config: {
      gateSetScript: '/checkout/gate-set/gate-set.mjs',
      imageOf: (digest) => `registry.example/ghost-platform@${digest}`,
      outDir: out,
      run,
    },
  };
}

describe('createRunGates: the release gates adapter', () => {
  it('returns a green report for the digest when gate-set exits 0', async () => {
    const h = await harness(0, (out) => writeRecord(out, DIGEST, ALL_GREEN));
    const report = await createRunGates(h.config)(DIGEST);
    expect(report).toEqual({ digest: DIGEST, results: ALL_GREEN });
    expect(assertGatesGreen(report, { digest: DIGEST })).toEqual({ ok: true });
  });

  it('passes the digest, its image and the out directory to gate-set run', async () => {
    const h = await harness(0, (out) => writeRecord(out, DIGEST, ALL_GREEN));
    await createRunGates(h.config)(DIGEST);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]?.script).toBe('/checkout/gate-set/gate-set.mjs');
    expect(h.calls[0]?.args).toEqual([
      'run',
      '--image',
      `registry.example/ghost-platform@${DIGEST}`,
      '--digest',
      DIGEST,
      '--out',
      h.config.outDir,
    ]);
  });

  it('returns a red report on exit 1, so the controller holds gate-red with the failing gate named', async () => {
    const red = [
      { name: 'overlay-check', ok: true },
      { name: 'smoke', ok: false },
      { name: 'node-env', ok: true },
    ];
    const h = await harness(1, (out) => writeRecord(out, DIGEST, red));
    const report = await createRunGates(h.config)(DIGEST);
    const verdict = assertGatesGreen(report, { digest: DIGEST });
    expect(verdict).toEqual({ ok: false, reason: 'gate-red', detail: 'red gates: smoke' });
  });

  it('treats a result whose ok is not exactly true as red (sabotage: a string "true" must not pass)', async () => {
    const odd = [
      { name: 'overlay-check', ok: true },
      { name: 'smoke', ok: 'true' },
    ];
    const h = await harness(0, (out) => writeRecord(out, DIGEST, odd));
    const report = await createRunGates(h.config)(DIGEST);
    expect(report.results).toEqual([
      { name: 'overlay-check', ok: true },
      { name: 'smoke', ok: false },
    ]);
    expect(assertGatesGreen(report, { digest: DIGEST }).ok).toBe(false);
  });

  it('returns a record for another digest unchanged, so the controller refuses it as a digest mismatch', async () => {
    const h = await harness(0, (out) => writeRecord(out, DIGEST, ALL_GREEN));
    // Ask for OTHER, but the record on disk under OTHER's name is for DIGEST.
    const hex = OTHER.slice('sha256:'.length);
    await writeFile(
      join(h.config.outDir, `gate-report-${hex}.json`),
      JSON.stringify({ schema: 'branchleft-gate-report/1', digest: DIGEST, results: ALL_GREEN })
    );
    const report = await createRunGates(h.config)(OTHER);
    expect(assertGatesGreen(report, { digest: OTHER })).toEqual({
      ok: false,
      reason: 'gate-digest-mismatch',
      detail: 'the gate report is not for the release digest',
    });
  });

  it('throws on exit 2 (unusable input), naming the exit and never reporting a report', async () => {
    const h = await harness(2, async () => {}, 'digest is not sha256');
    await expect(createRunGates(h.config)(DIGEST)).rejects.toThrow(/exited 2/);
  });

  it('throws when exit 0 leaves no record behind', async () => {
    const h = await harness(0, async () => {});
    await expect(createRunGates(h.config)(DIGEST)).rejects.toThrow(/no gate report/);
  });

  it('throws when the record is not a gate report', async () => {
    const h = await harness(0, async (out) => {
      await mkdir(out, { recursive: true });
      await writeFile(join(out, `gate-report-${HEX}.json`), '{"not":"a report"}');
    });
    await expect(createRunGates(h.config)(DIGEST)).rejects.toThrow(/not a gate report/);
  });

  it('refuses a digest that is not sha256 before running anything', async () => {
    const h = await harness(0, (out) => writeRecord(out, DIGEST, ALL_GREEN));
    await expect(createRunGates(h.config)('ghost-platform:ci')).rejects.toThrow(/sha256/);
    expect(h.calls).toHaveLength(0);
  });

  it('refuses a record with no results, which is zero gates, not green', async () => {
    const h = await harness(0, (out) => writeRecord(out, DIGEST, []));
    const report = await createRunGates(h.config)(DIGEST);
    expect(assertGatesGreen(report, { digest: DIGEST }).ok).toBe(false);
  });
});
