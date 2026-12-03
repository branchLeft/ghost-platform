/**
 * Sabotage pairs for the release source. Each one breaks a real line of
 * `src/releaseSource.ts` in a throwaway copy, asserts the property FAILS on
 * that copy, then asserts it HOLDS on the real module. A property that held on
 * both would prove nothing about the line.
 */
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { makeTempDir } from '../../src/atomicFile.js';
import * as real from '../../src/releaseSource.js';
import { removeAll } from './helpers/chainFixtures.js';
import {
  candidateEntry,
  consentPredicate,
  fastPredicate,
  fakeGhDir,
  GATES,
  goodRig,
  verifiedRow,
  type RigInput,
} from './helpers/releaseFixtures.js';
import { cleanupSabotageTmp, importSabotaged, type Mutation } from './helpers/sourceSabotage.js';

type Module = typeof real;

const dirs: string[] = [];
afterEach(async () => {
  await removeAll(dirs);
});
afterAll(() => {
  cleanupSabotageTmp();
});

const sabotaged = (...mutations: Mutation[]): Promise<Module> =>
  importSabotaged<Module>('releaseSource.ts', mutations);

/** The pair: `gives` is false on the sabotaged copy and true on the real module. */
async function expectPair(
  mutations: Mutation[],
  scenario: (mod: Module) => Promise<boolean>
): Promise<void> {
  expect(await scenario(await sabotaged(...mutations))).toBe(false);
  expect(await scenario(real)).toBe(true);
}

const mutate = (find: string, replace: string): Mutation => ({
  file: 'releaseSource.ts',
  find,
  replace,
});

/** True when the reading is no release. */
const noRelease = async (mod: Module, input: Partial<RigInput>): Promise<boolean> =>
  (await mod.createReadRelease(goodRig(input).config)()).status !== 'release';

describe('release source sabotage pairs', () => {
  it('a verifier that exits non-zero is no release', async () => {
    const stdout = JSON.stringify([verifiedRow('a', fastPredicate('a'))]);
    await expectPair([mutate('if (verified.exitCode !== 0) {', 'if (false) {')], (mod) =>
      noRelease(mod, { exitCode: 1, stdout })
    );
  });

  it('a statement for another digest is no release', async () => {
    const stdout = JSON.stringify([verifiedRow('b', fastPredicate('a'))]);
    await expectPair(
      [
        mutate(
          'if (subjects.length !== 1 || `sha256:${String(subjectDigest)}` !== digest) {',
          'if (false) {'
        ),
      ],
      (mod) => noRelease(mod, { stdout })
    );
  });

  it('a predicate for another digest is no release', async () => {
    const stdout = JSON.stringify([verifiedRow('a', fastPredicate('b'))]);
    await expectPair([mutate('if (value.digest !== digest) return', 'if (false) return')], (mod) =>
      noRelease(mod, { stdout })
    );
  });

  it('a version that is not a plain tag is no release', async () => {
    const odd = fastPredicate('a', { version: 'latest' });
    await expectPair(
      [mutate("typeof version !== 'string' || !RELEASE_TAG.test(version)", 'false')],
      (mod) =>
        noRelease(mod, {
          assets: { a: JSON.stringify(odd) },
          stdout: JSON.stringify([verifiedRow('a', odd)]),
        })
    );
  });

  it('an unknown route is no release', async () => {
    const odd = fastPredicate('a', { route: 'auto' });
    await expectPair([mutate("route !== 'fast-path' && route !== 'consent'", 'false')], (mod) =>
      noRelease(mod, {
        assets: { a: JSON.stringify(odd) },
        stdout: JSON.stringify([verifiedRow('a', odd)]),
      })
    );
  });

  it('a fast-path verdict that contradicts itself with a red gate record is no release', async () => {
    const odd = fastPredicate('a', {
      gates: { ok: false, results: GATES.map((name) => ({ name, ok: true })) },
    });
    await expectPair([mutate('if (gates.ok !== true) return', 'if (false) return')], (mod) =>
      noRelease(mod, {
        assets: { a: JSON.stringify(odd) },
        stdout: JSON.stringify([verifiedRow('a', odd)]),
      })
    );
  });

  it('a fast-path verdict missing a required gate is no release', async () => {
    const odd = fastPredicate('a', {
      gates: { ok: true, results: GATES.slice(1).map((name) => ({ name, ok: true })) },
    });
    await expectPair(
      [mutate('if (rows.length !== 1 || !isRecord(row) || row.ok !== true) {', 'if (false) {')],
      (mod) =>
        noRelease(mod, {
          assets: { a: JSON.stringify(odd) },
          stdout: JSON.stringify([verifiedRow('a', odd)]),
        })
    );
  });

  it('a fast-path verdict that lists a refusal is no release', async () => {
    const odd = fastPredicate('a', { refusals: [{ source: 'gates' }] });
    await expectPair([mutate('if (refusals.length > 0) return', 'if (false) return')], (mod) =>
      noRelease(mod, {
        assets: { a: JSON.stringify(odd) },
        stdout: JSON.stringify([verifiedRow('a', odd)]),
      })
    );
  });

  it('verified statements that disagree are no release', async () => {
    const stdout = JSON.stringify([
      verifiedRow('a', fastPredicate('a')),
      verifiedRow('a', consentPredicate('a')),
    ]);
    await expectPair([mutate('if (!agree) return', 'if (false) return')], (mod) =>
      noRelease(mod, { stdout })
    );
  });

  it('an asset that disagrees with the verified verdict is no release', async () => {
    const asset = { ...fastPredicate('a'), route: 'consent' };
    await expectPair([mutate('asset.route !== predicate.route', 'false')], (mod) =>
      noRelease(mod, { assets: { a: JSON.stringify(asset) } })
    );
  });

  it('a draft candidate is never the release', async () => {
    const draftPredicate = fastPredicate('b');
    const input: Partial<RigInput> = {
      listing: JSON.stringify([
        candidateEntry('a', '2026-11-20T10:00:00Z'),
        candidateEntry('b', '2026-11-25T10:00:00Z', { draft: true }),
      ]),
      assets: { a: JSON.stringify(fastPredicate('a')), b: JSON.stringify(draftPredicate) },
      stdout: JSON.stringify([verifiedRow('b', draftPredicate)]),
    };
    await expectPair(
      [mutate('if (entry.draft !== false || entry.prerelease !== false) continue;', '')],
      (mod) => noRelease(mod, input)
    );
  });

  it('the newest candidate is the one examined, so a refused newest is not skipped', async () => {
    const input: Partial<RigInput> = {
      listing: JSON.stringify([
        candidateEntry('a', '2026-11-20T10:00:00Z'),
        candidateEntry('b', '2026-11-25T10:00:00Z'),
      ]),
      assets: { a: JSON.stringify(fastPredicate('a')), b: JSON.stringify(fastPredicate('b')) },
      // Only the older candidate's verdict verifies; the newest has none.
      stdout: JSON.stringify([verifiedRow('a', fastPredicate('a'))]),
    };
    await expectPair(
      [mutate('b.publishedAt - a.publishedAt', 'a.publishedAt - b.publishedAt')],
      (mod) => noRelease(mod, input)
    );
  });

  it('the verifier child receives no variable outside the list', async () => {
    const scenario = async (mod: Module): Promise<boolean> => {
      const r = goodRig({ environment: { PATH: fakeGhDir(), ANTHROPIC_API_KEY: 'sk-model' } });
      await mod.createReadRelease(r.config)();
      return r.verified[0]?.options.env.ANTHROPIC_API_KEY === undefined;
    };
    await expectPair(
      [mutate('for (const key of CHILD_ENV_KEYS) {', 'for (const key of Object.keys(source)) {')],
      scenario
    );
  });

  it('a verifier that outlives its deadline is killed, not waited for', async () => {
    const dir = await makeTempDir('ring-controller-release-source-sabotage-');
    dirs.push(dir);
    const gh = join(dir, 'gh');
    const verdict = JSON.stringify([verifiedRow('a', fastPredicate('a'))]);
    await writeFile(join(dir, 'out.json'), verdict);
    await writeFile(gh, `#!/bin/sh\nsleep 2\ncat ${join(dir, 'out.json')}\n`);
    await chmod(gh, 0o755);
    const scenario = async (mod: Module): Promise<boolean> => {
      const r = goodRig();
      const reading = await mod.createReadRelease({
        fetchText: r.config.fetchText!,
        environment: { PATH: `${dirname(gh)}:/usr/bin:/bin` },
        verifyTimeoutMs: 300,
      })();
      return reading.status !== 'release';
    };
    // The verifier's child is started by the no-shell helper in releaseGates.ts (the one file allowed to spawn).
    await expectPair(
      [
        {
          file: 'releaseGates.ts',
          find: "timeout: options.timeoutMs,\n        killSignal: 'SIGKILL',\n        maxBuffer: NO_SHELL_MAX_OUTPUT_BYTES,",
          replace:
            "timeout: 0,\n        killSignal: 'SIGKILL',\n        maxBuffer: NO_SHELL_MAX_OUTPUT_BYTES,",
        },
      ],
      scenario
    );
    // Nothing was left to read afterwards.
    expect((await readFile(join(dir, 'out.json'), 'utf8')).length).toBeGreaterThan(0);
  });
});
