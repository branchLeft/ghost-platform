import { access, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { makeTempDir } from '../../src/atomicFile.js';
import { assertGatesGreen } from '../../src/gates.js';
import {
  createRunGates,
  type GateSetRun,
  type GateSetRunnerConfig,
  gateSetEnvironment,
  REQUIRED_GATES,
  type ResolvedBinary,
  runGateSetProcess,
} from '../../src/releaseGates.js';
import { removeAll } from './helpers/chainFixtures.js';
/** The gate-set script that enforces the seven-gate list; a test pins REQUIRED_GATES to it. */
const GATE_SET_MODULE = fileURLToPath(
  new URL('../../../../gate-set/gate-set.mjs', import.meta.url)
);

const dirs: string[] = [];
afterEach(async () => {
  await removeAll(dirs);
});

const DIGEST = `sha256:${'a'.repeat(64)}`;
const OTHER = `sha256:${'b'.repeat(64)}`;

async function temp(): Promise<string> {
  const dir = await makeTempDir('ring-controller-release-gates-');
  dirs.push(dir);
  return dir;
}

function recordPath(out: string, digest: string): string {
  return join(out, `gate-report-${digest.slice('sha256:'.length)}.json`);
}

/** Writes a gate record the way gate-set's `run` names it, under `out`. */
async function writeRecord(out: string, digest: string, results: unknown): Promise<void> {
  await mkdir(out, { recursive: true });
  const body = { schema: 'branchleft-gate-report/1', digest, results };
  await writeFile(recordPath(out, digest), JSON.stringify(body));
}

const ALL_SEVEN = REQUIRED_GATES.map((name) => ({ name, ok: true }));

/** A child script that writes a record when run. Used by the real-process tests. */
async function childScript(body: string): Promise<string> {
  const dir = await temp();
  const file = join(dir, 'child.mjs');
  await writeFile(file, body);
  return file;
}

interface Harness {
  config: GateSetRunnerConfig;
  calls: { script: string; args: readonly string[] }[];
}

/**
 * A runner that behaves like gate-set: `writeDuring` runs after the adapter has
 * cleared the digest's record, and then the child exits with `exitCode`.
 */
async function harness(
  exitCode: number,
  writeDuring: (out: string) => Promise<void>
): Promise<Harness> {
  const out = await temp();
  const calls: Harness['calls'] = [];
  const run: GateSetRun = async (script, args) => {
    calls.push({ script, args });
    await writeDuring(out);
    return { exitCode };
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
    const h = await harness(0, (out) => writeRecord(out, DIGEST, ALL_SEVEN));
    const report = await createRunGates(h.config)(DIGEST);
    expect(report).toEqual({ digest: DIGEST, results: ALL_SEVEN });
    expect(assertGatesGreen(report, { digest: DIGEST })).toEqual({ ok: true });
  });

  it('passes the digest, its image and the out directory to gate-set run', async () => {
    const h = await harness(0, (out) => writeRecord(out, DIGEST, ALL_SEVEN));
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
    const red = ALL_SEVEN.map((r) => (r.name === 'smoke' ? { ...r, ok: false } : r));
    const h = await harness(1, (out) => writeRecord(out, DIGEST, red));
    const report = await createRunGates(h.config)(DIGEST);
    expect(assertGatesGreen(report, { digest: DIGEST })).toEqual({
      ok: false,
      reason: 'gate-red',
      detail: 'red gates: smoke',
    });
  });

  it('treats a result whose ok is not exactly true as red (a string "true" must not pass)', async () => {
    const odd = ALL_SEVEN.map((r) => (r.name === 'smoke' ? { ...r, ok: 'true' } : r));
    const h = await harness(0, (out) => writeRecord(out, DIGEST, odd));
    const report = await createRunGates(h.config)(DIGEST);
    expect(report.results.find((r) => r.name === 'smoke')).toEqual({ name: 'smoke', ok: false });
    expect(assertGatesGreen(report, { digest: DIGEST }).ok).toBe(false);
  });

  it('returns a record for another digest unchanged, so the controller refuses it as a digest mismatch', async () => {
    const h = await harness(0, async (out) => {
      // Gate-set wrote a DIGEST record under OTHER's file name.
      await mkdir(out, { recursive: true });
      await writeFile(
        recordPath(out, OTHER),
        JSON.stringify({ schema: 'branchleft-gate-report/1', digest: DIGEST, results: ALL_SEVEN })
      );
    });
    const report = await createRunGates(h.config)(OTHER);
    expect(assertGatesGreen(report, { digest: OTHER })).toEqual({
      ok: false,
      reason: 'gate-digest-mismatch',
      detail: 'the gate report is not for the release digest',
    });
  });

  it('throws on exit 2 (unusable input)', async () => {
    const h = await harness(2, async () => {});
    await expect(createRunGates(h.config)(DIGEST)).rejects.toThrow(/exited 2/);
  });

  it('throws when exit 0 leaves no record behind', async () => {
    const h = await harness(0, async () => {});
    await expect(createRunGates(h.config)(DIGEST)).rejects.toThrow(/no gate report/);
  });

  it('throws when the record is not a gate report', async () => {
    const h = await harness(0, async (out) => {
      await mkdir(out, { recursive: true });
      await writeFile(recordPath(out, DIGEST), '{"not":"a report"}');
    });
    await expect(createRunGates(h.config)(DIGEST)).rejects.toThrow(/not a gate report/);
  });

  it('refuses a digest that is not sha256 before running anything', async () => {
    const h = await harness(0, (out) => writeRecord(out, DIGEST, ALL_SEVEN));
    await expect(createRunGates(h.config)('ghost-platform:ci')).rejects.toThrow(/sha256/);
    expect(h.calls).toHaveLength(0);
  });

  it('refuses a record with no results, which is zero gates, not green', async () => {
    const h = await harness(0, (out) => writeRecord(out, DIGEST, []));
    await expect(createRunGates(h.config)(DIGEST)).rejects.toThrow(/missing or repeats/);
  });
});

describe('createRunGates: a stale record never passes', () => {
  it('a runner that exits 1 and writes nothing cannot pass a green record left for the digest', async () => {
    const h = await harness(1, async () => {});
    await writeRecord(h.config.outDir, DIGEST, ALL_SEVEN); // planted by an earlier run
    await expect(createRunGates(h.config)(DIGEST)).rejects.toThrow(/no gate report/);
    await expect(access(recordPath(h.config.outDir, DIGEST))).rejects.toThrow();
  });

  it('a child that throws (exit 1, writes nothing) cannot pass an earlier green record', async () => {
    const out = await temp();
    await writeRecord(out, DIGEST, ALL_SEVEN);
    const script = await childScript("throw new Error('gate-set crashed before writing');\n");
    const config: GateSetRunnerConfig = {
      gateSetScript: script,
      imageOf: () => 'registry.example/ghost-platform:ci',
      outDir: out,
    };
    await expect(createRunGates(config)(DIGEST)).rejects.toThrow(/no gate report/);
  });
});

describe('createRunGates: all seven required gates must be present, once each', () => {
  it('pins the adapter list to the list gate-set enforces', async () => {
    const gateSet = (await import(/* @vite-ignore */ GATE_SET_MODULE)) as {
      REQUIRED_GATES: string[];
    };
    expect([...REQUIRED_GATES]).toEqual([...gateSet.REQUIRED_GATES]);
  });

  it.each(REQUIRED_GATES.map((name) => [name]))(
    'a green record missing %s holds the release',
    async (missingName) => {
      const partial = ALL_SEVEN.filter((r) => r.name !== missingName);
      const h = await harness(0, (out) => writeRecord(out, DIGEST, partial));
      await expect(createRunGates(h.config)(DIGEST)).rejects.toThrow(
        new RegExp(`missing or repeats: ${missingName}`)
      );
    }
  );

  it('a record holding only smoke:true holds the release', async () => {
    const h = await harness(0, (out) => writeRecord(out, DIGEST, [{ name: 'smoke', ok: true }]));
    await expect(createRunGates(h.config)(DIGEST)).rejects.toThrow(/missing or repeats/);
  });

  it('a gate named twice holds the release', async () => {
    const h = await harness(0, (out) =>
      writeRecord(out, DIGEST, [...ALL_SEVEN, { name: 'smoke', ok: true }])
    );
    await expect(createRunGates(h.config)(DIGEST)).rejects.toThrow(/repeats: smoke/);
  });

  it('extra gates beyond the seven are allowed when all seven are present once', async () => {
    const h = await harness(0, (out) =>
      writeRecord(out, DIGEST, [...ALL_SEVEN, { name: 'extra-gate', ok: true }])
    );
    const report = await createRunGates(h.config)(DIGEST);
    expect(assertGatesGreen(report, { digest: DIGEST }).ok).toBe(true);
  });
});

describe('createRunGates: the child is bounded and kept small', () => {
  it('kills a child that runs past its limit and throws', async () => {
    const out = await temp();
    const script = await childScript('setTimeout(() => {}, 60000);\n');
    const config: GateSetRunnerConfig = {
      gateSetScript: script,
      imageOf: () => 'registry.example/ghost-platform:ci',
      outDir: out,
      timeoutMs: 300,
    };
    const started = Date.now();
    await expect(createRunGates(config)(DIGEST)).rejects.toThrow(/killed/);
    expect(Date.now() - started).toBeLessThan(10000);
  });

  it('gives the child only the minimal environment, not the controller secrets', async () => {
    const environment = { PATH: '/usr/bin:/bin', RING_TEST_SECRET: 'do-not-pass' };
    expect(gateSetEnvironment(environment)).not.toHaveProperty('RING_TEST_SECRET');
    {
      const out = await temp();
      // The child writes an all-green record only when the secret is absent.
      const script = await childScript(`
        import { writeFileSync } from 'node:fs';
        if (process.env.RING_TEST_SECRET !== undefined) process.exit(1);
        const args = process.argv;
        const out = args[args.indexOf('--out') + 1];
        const digest = args[args.indexOf('--digest') + 1];
        const names = ${JSON.stringify(REQUIRED_GATES)};
        const results = names.map((name) => ({ name, ok: true }));
        writeFileSync(out + '/gate-report-' + digest.slice(7) + '.json',
          JSON.stringify({ schema: 'branchleft-gate-report/1', digest, results }));
        process.exit(0);
      `);
      const config: GateSetRunnerConfig = {
        gateSetScript: script,
        imageOf: () => 'registry.example/ghost-platform:ci',
        outDir: out,
        environment,
      };
      const report = await createRunGates(config)(DIGEST);
      expect(assertGatesGreen(report, { digest: DIGEST })).toEqual({ ok: true });
    }
  });

  it('keeps a child stderr out of the thrown message', async () => {
    const out = await temp();
    const script = await childScript(
      "process.stderr.write('TOKEN=abc123 image=private/host/path\\n'); process.exit(2);\n"
    );
    const config: GateSetRunnerConfig = {
      gateSetScript: script,
      imageOf: () => 'registry.example/ghost-platform:ci',
      outDir: out,
    };
    const error = await createRunGates(config)(DIGEST).then(
      () => null,
      (caught: unknown) => caught
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/exited 2/);
    expect((error as Error).message).not.toMatch(/abc123|private\/host/);
  });

  it('runGateSetProcess resolves the real exit code of a child', async () => {
    const script = await childScript('process.exit(1);\n');
    const result = await runGateSetProcess(script, [], { timeoutMs: 10000, env: {} });
    expect(result).toEqual({ exitCode: 1 });
  });

  it('returns the complete record when gate-set prints more than 1 MiB', async () => {
    const out = await temp();
    // A noisy gate run: 2 MiB of container output, then a complete green record.
    const script = await childScript(`
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
process.stdout.write('x'.repeat(2 * 1024 * 1024) + '\\n');
const digest = arg('--digest');
const body = { schema: 'branchleft-gate-report/1', digest, results: ${JSON.stringify(
      REQUIRED_GATES
    )}.map((name) => ({ name, ok: true })) };
writeFileSync(join(arg('--out'), 'gate-report-' + digest.slice('sha256:'.length) + '.json'), JSON.stringify(body));
`);
    const config: GateSetRunnerConfig = {
      gateSetScript: script,
      imageOf: () => 'registry.example/ghost-platform:ci',
      outDir: out,
    };
    const report = await createRunGates(config)(DIGEST);
    expect(report.digest).toBe(DIGEST);
    expect(report.results).toHaveLength(REQUIRED_GATES.length);
    expect(report.results.every((result) => result.ok)).toBe(true);
  });
});

describe('ResolvedBinary is nominal: a literal with a path is not one', () => {
  it('refuses an object literal typed as ResolvedBinary (checked by tsc, not at run time)', () => {
    // @ts-expect-error a ResolvedBinary carries a private brand; only the resolver can make one
    const forged: ResolvedBinary = { path: '/bin/sh' };
    expect(forged.path).toBe('/bin/sh');
  });
});
