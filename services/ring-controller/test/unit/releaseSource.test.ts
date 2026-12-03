import { realpathSync } from 'node:fs';
import { chmod, readFile, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { makeTempDir } from '../../src/atomicFile.js';
import {
  CANDIDATE_TAG_PATTERN,
  createFetchText,
  createReadRelease,
  PROMOTION_PREDICATE_TYPE,
  PROMOTION_SIGNER_WORKFLOW,
  RELEASE_IMAGE,
  RELEASE_REPO,
  verifierEnvironment,
  verifyArguments,
  type ReleaseReading,
} from '../../src/releaseSource.js';
import { resolveAllowedBinary } from '../../src/releaseGates.js';
import { removeAll } from './helpers/chainFixtures.js';
import {
  assetUrl,
  candidateEntry,
  consentPredicate,
  digestOf,
  fakeGhDir,
  fastPredicate,
  goodRig,
  hex,
  LISTING_BASE,
  LISTING_URL,
  rig,
  tagOf,
  verifiedRow,
  GATES,
} from './helpers/releaseFixtures.js';

const GATE_SET_MODULE = fileURLToPath(
  new URL('../../../../gate-set/gate-set.mjs', import.meta.url)
);

const dirs: string[] = [];
afterEach(async () => {
  await removeAll(dirs);
});

async function temp(): Promise<string> {
  const dir = await makeTempDir('ring-controller-release-source-');
  dirs.push(dir);
  return dir;
}

function refusal(reading: ReleaseReading): string {
  if (reading.status !== 'refused') throw new Error(`expected refused, got ${reading.status}`);
  return reading.reason;
}

describe('the release source reads one verified release', () => {
  it('returns digest, version and route from the verified verdict', async () => {
    const { config } = goodRig();
    expect(await createReadRelease(config)()).toEqual({
      status: 'release',
      release: { digest: digestOf('a'), version: 'v6.66.0', route: 'fast-path' },
    });
  });

  it('returns a consent verdict as the refused route, which the controller holds', async () => {
    const predicate = consentPredicate('a');
    const { config } = goodRig({
      assets: { a: JSON.stringify(predicate) },
      stdout: JSON.stringify([verifiedRow('a', predicate)]),
    });
    expect(await createReadRelease(config)()).toEqual({
      status: 'release',
      release: { digest: digestOf('a'), version: 'v6.66.0', route: 'consent' },
    });
  });

  it('verifies the digest the tag names, with every identity flag fixed', async () => {
    const r = goodRig();
    await createReadRelease(r.config)();
    expect(r.verified).toHaveLength(1);
    const args = r.verified[0]?.args ?? [];
    expect(args).toEqual(verifyArguments(digestOf('a')));
    expect(args).toContain(`oci://${RELEASE_IMAGE}@${digestOf('a')}`);
    expect(args).toContain(PROMOTION_SIGNER_WORKFLOW);
    expect(args).toContain(PROMOTION_PREDICATE_TYPE);
    expect(args).toContain('--deny-self-hosted-runners');
    expect(args).toContain('--bundle-from-oci');
    expect(args[args.indexOf('--repo') + 1]).toBe(RELEASE_REPO);
    expect(args[args.indexOf('--source-ref') + 1]).toBe('refs/heads/main');
  });

  it('takes the newest candidate and ignores other releases, drafts and pre-releases', async () => {
    const newestPredicate = fastPredicate('b', { version: 'v6.67.0' });
    const r = rig({
      listing: JSON.stringify([
        { tag_name: 'ring-controller-v0.1.1', draft: false, prerelease: false },
        candidateEntry('d', '2026-11-27T10:00:00Z', { draft: true }),
        candidateEntry('e', '2026-11-26T10:00:00Z', { prerelease: true }),
        candidateEntry('a', '2026-11-20T10:00:00Z'),
        candidateEntry('b', '2026-11-25T10:00:00Z'),
      ]),
      assets: { b: JSON.stringify(newestPredicate) },
      stdout: JSON.stringify([verifiedRow('b', newestPredicate)]),
    });
    const reading = await createReadRelease(r.config)();
    expect(reading).toEqual({
      status: 'release',
      release: { digest: digestOf('b'), version: 'v6.67.0', route: 'fast-path' },
    });
    expect(r.fetched).toEqual([LISTING_URL, assetUrl('b')]);
  });

  it('pins every candidate tag to a full lower-case digest', () => {
    expect(CANDIDATE_TAG_PATTERN.test(tagOf('a'))).toBe(true);
    expect(CANDIDATE_TAG_PATTERN.test(`promotion-${'A'.repeat(64)}`)).toBe(false);
    expect(CANDIDATE_TAG_PATTERN.test(`promotion-${'a'.repeat(63)}`)).toBe(false);
    expect(CANDIDATE_TAG_PATTERN.test(`${tagOf('a')}-rc`)).toBe(false);
  });

  it('agrees with the gate set about which gates a fast-path verdict needs', async () => {
    const mod = (await import(pathToFileURL(GATE_SET_MODULE).href)) as {
      REQUIRED_GATES: readonly string[];
    };
    expect([...GATES]).toEqual([...mod.REQUIRED_GATES]);
  });
});

describe('no candidate published is no release, never a default', () => {
  it('is none for an empty listing and for a listing of other releases only', async () => {
    for (const listing of [
      '[]',
      JSON.stringify([{ tag_name: 'render-core-v1.0.0', draft: false, prerelease: false }]),
      JSON.stringify([candidateEntry('a', '2026-11-20T10:00:00Z', { draft: true })]),
    ]) {
      const r = rig({ listing });
      expect(await createReadRelease(r.config)()).toEqual({ status: 'none' });
      expect(r.verified).toHaveLength(0);
    }
  });
});

describe('an unreadable, unverifiable or malformed candidate is refused', () => {
  const reasonOf = async (r: ReturnType<typeof rig>): Promise<string> =>
    refusal(await createReadRelease(r.config)());

  it('refuses a listing that cannot be read', async () => {
    const r = rig({
      listing: () => {
        throw new Error('network down');
      },
    });
    expect(await reasonOf(r)).toBe('listing-unreadable');
    expect(r.verified).toHaveLength(0);
  });

  it.each([
    ['not JSON', 'not json'],
    ['not a list', '{}'],
    ['an entry with no tag', '[{}]'],
    ['a candidate with no publish time', JSON.stringify([candidateEntry('a', 'never')])],
    [
      'a candidate with no asset list',
      JSON.stringify([candidateEntry('a', '2026-11-20T10:00:00Z', { assets: 'x' })]),
    ],
    [
      'a candidate with an unnamed asset',
      JSON.stringify([candidateEntry('a', '2026-11-20T10:00:00Z', { assets: [{}] })]),
    ],
  ])('refuses a listing that is %s', async (_name, listing) => {
    const r = rig({ listing });
    expect(await reasonOf(r)).toBe('listing-malformed');
    expect(r.verified).toHaveLength(0);
  });

  it('refuses two candidates published at the same moment', async () => {
    const r = rig({
      listing: JSON.stringify([
        candidateEntry('a', '2026-11-20T10:00:00Z'),
        candidateEntry('b', '2026-11-20T10:00:00Z'),
      ]),
    });
    expect(await reasonOf(r)).toBe('newest-ambiguous');
  });

  it.each([
    ['no predicate asset', []],
    [
      'the predicate asset twice',
      [{ name: 'promotion-predicate.json' }, { name: 'promotion-predicate.json' }],
    ],
    ['only another asset', [{ name: 'notes.txt' }]],
  ])('refuses a candidate with %s', async (_name, assets) => {
    const r = rig({
      listing: JSON.stringify([candidateEntry('a', '2026-11-20T10:00:00Z', { assets })]),
    });
    expect(await reasonOf(r)).toBe('asset-missing');
    expect(r.verified).toHaveLength(0);
  });

  it('refuses an asset that cannot be read', async () => {
    const r = goodRig({ assets: {} });
    expect(await reasonOf(r)).toBe('asset-unreadable');
    expect(r.verified).toHaveLength(0);
  });

  it.each([
    ['not JSON', 'nope'],
    ['not an object', '[]'],
  ])('refuses an asset that is %s', async (_name, body) => {
    const r = goodRig({ assets: { a: body } });
    expect(await reasonOf(r)).toBe('asset-malformed');
    expect(r.verified).toHaveLength(0);
  });

  it('refuses when the verifier cannot run or is killed', async () => {
    expect(await reasonOf(goodRig({ runThrows: true }))).toBe('verify-failed');
  });

  it.each([1, 2, 127])('refuses a verifier that exits %i, whatever it printed', async (code) => {
    const predicate = fastPredicate('a');
    const r = goodRig({ exitCode: code, stdout: JSON.stringify([verifiedRow('a', predicate)]) });
    expect(await reasonOf(r)).toBe('verify-failed');
  });

  it('refuses verifier output that is not JSON', async () => {
    expect(await reasonOf(goodRig({ stdout: 'verified!' }))).toBe('verify-output-unreadable');
  });

  it.each([
    ['an empty list', '[]'],
    ['an object', '{}'],
    ['rows with no statement', '[{}, {"verificationResult":{}}]'],
  ])('refuses verifier output that is %s', async (_name, stdout) => {
    expect(await reasonOf(goodRig({ stdout }))).toBe('no-verified-statement');
  });

  it('refuses verified statements of another predicate type only', async () => {
    const predicate = fastPredicate('a');
    const stdout = JSON.stringify([
      verifiedRow('a', predicate, { predicateType: 'https://slsa.dev/provenance/v1' }),
    ]);
    expect(await reasonOf(goodRig({ stdout }))).toBe('no-verified-statement');
  });

  it('refuses a statement for another digest', async () => {
    const predicate = fastPredicate('a');
    const stdout = JSON.stringify([verifiedRow('b', predicate)]);
    expect(await reasonOf(goodRig({ stdout }))).toBe('subject-mismatch');
  });

  it.each([
    ['no subject', []],
    ['two subjects', [{ digest: { sha256: hex('a') } }, { digest: { sha256: hex('b') } }]],
    ['a subject with no digest', [{}]],
  ])('refuses a statement with %s', async (_name, subjects) => {
    const predicate = fastPredicate('a');
    const stdout = JSON.stringify([verifiedRow('a', predicate, { subjects })]);
    expect(await reasonOf(goodRig({ stdout }))).toBe('subject-mismatch');
  });

  it('refuses a statement whose subject is not an array', async () => {
    const predicate = fastPredicate('a');
    const stdout = JSON.stringify([verifiedRow('a', predicate, { subjects: 'x' })]);
    expect(await reasonOf(goodRig({ stdout }))).toBe('subject-mismatch');
  });

  const malformed: [string, unknown][] = [
    ['a predicate that is not an object', 'x'],
    ['another schema', fastPredicate('a', { schema: 'promotion/v2' })],
    ['a predicate for another digest', fastPredicate('b')],
    ['a version that is not a plain tag', fastPredicate('a', { version: 'v6.66.0-rc.1' })],
    ['a version that is missing', fastPredicate('a', { version: undefined })],
    ['a from-version that is not a plain tag', fastPredicate('a', { fromVersion: '6.65.0' })],
    ['a from-version that is missing', fastPredicate('a', { fromVersion: undefined })],
    ['no policy hash', fastPredicate('a', { policySha256: 'abc' })],
    ['no policy hash at all', fastPredicate('a', { policySha256: undefined })],
    ['a route that is neither', fastPredicate('a', { route: 'yolo' })],
    ['no classification', fastPredicate('a', { classification: undefined })],
    ['no gate section', fastPredicate('a', { gates: undefined })],
    ['refusals that are not a list', fastPredicate('a', { refusals: {} })],
    ['gate results that are not a list', fastPredicate('a', { gates: { ok: true, results: {} } })],
    ['a fast-path verdict that lists a refusal', fastPredicate('a', { refusals: [{}] })],
    [
      'a fast-path verdict without a reversible classification',
      fastPredicate('a', { classification: { ok: false } }),
    ],
    [
      'a fast-path verdict with a red gate record',
      fastPredicate('a', {
        gates: { ok: false, results: GATES.map((name) => ({ name, ok: true })) },
      }),
    ],
    [
      'a fast-path verdict missing a gate',
      fastPredicate('a', {
        gates: { ok: true, results: GATES.slice(1).map((name) => ({ name, ok: true })) },
      }),
    ],
    [
      'a fast-path verdict naming a gate twice',
      fastPredicate('a', {
        gates: {
          ok: true,
          results: [...GATES, 'smoke'].map((name) => ({ name, ok: true })),
        },
      }),
    ],
    [
      'a fast-path verdict with a red gate',
      fastPredicate('a', {
        gates: {
          ok: true,
          results: GATES.map((name) => ({ name, ok: name !== 'storage' })),
        },
      }),
    ],
    [
      'a fast-path verdict with a red extra gate row',
      fastPredicate('a', {
        gates: {
          ok: true,
          results: [...GATES.map((name) => ({ name, ok: true })), { name: 'extra', ok: false }],
        },
      }),
    ],
    [
      'a fast-path verdict with an extra row that is not an object',
      fastPredicate('a', {
        gates: { ok: true, results: [...GATES.map((name) => ({ name, ok: true })), 7] },
      }),
    ],
  ];
  it.each(malformed)('refuses %s', async (_name, predicate) => {
    const stdout = JSON.stringify([verifiedRow('a', predicate)]);
    expect(await reasonOf(goodRig({ stdout }))).toBe('predicate-malformed');
  });

  it('refuses verified statements that disagree about the release', async () => {
    const stdout = JSON.stringify([
      verifiedRow('a', fastPredicate('a')),
      verifiedRow('a', consentPredicate('a')),
    ]);
    expect(await reasonOf(goodRig({ stdout }))).toBe('statements-disagree');
  });

  it('accepts two verified statements that agree', async () => {
    const stdout = JSON.stringify([
      verifiedRow('a', fastPredicate('a')),
      verifiedRow('a', fastPredicate('a')),
    ]);
    expect((await createReadRelease(goodRig({ stdout }).config)()).status).toBe('release');
  });

  it.each([
    ['digest', { digest: digestOf('b') }],
    ['version', { version: 'v6.99.0' }],
    ['from-version', { fromVersion: 'v6.1.0' }],
    ['route', { route: 'consent' }],
  ])('refuses an asset that differs from the verified verdict in its %s', async (_n, change) => {
    const asset = { ...fastPredicate('a'), ...change };
    const r = goodRig({ assets: { a: JSON.stringify(asset) } });
    expect(await reasonOf(r)).toBe('asset-mismatch');
  });

  it('never falls back to an older candidate when the newest is refused', async () => {
    const olderPredicate = fastPredicate('a');
    const r = rig({
      listing: JSON.stringify([
        candidateEntry('a', '2026-11-20T10:00:00Z'),
        candidateEntry('b', '2026-11-25T10:00:00Z'),
      ]),
      assets: { a: JSON.stringify(olderPredicate), b: JSON.stringify(fastPredicate('b')) },
      exitCode: 1,
    });
    expect(await reasonOf(r)).toBe('verify-failed');
    expect(r.verified).toHaveLength(1);
    expect(r.verified[0]?.args).toContain(`oci://${RELEASE_IMAGE}@${digestOf('b')}`);
  });

  it('turns an unexpected failure into a refusal, never a rejection', async () => {
    const r = goodRig();
    const read = createReadRelease({
      ...r.config,
      run: () => {
        throw new TypeError('boom');
      },
    });
    expect(refusal(await read())).toBe('verify-failed');
    const hostile = new Proxy(
      {},
      {
        get: () => {
          throw new Error('unreachable');
        },
      }
    ) as Record<string, string>;
    const environmentThrows = goodRig({ environment: hostile });
    expect(refusal(await createReadRelease(environmentThrows.config)())).toBe(
      'release-source-failed'
    );
  });

  it('carries fixed wording only, never a response body or child output', async () => {
    const secret = 'ghp_SECRETVALUE';
    const reading = await createReadRelease(goodRig({ exitCode: 1, stdout: secret }).config)();
    expect(JSON.stringify(reading)).not.toContain(secret);
    const listing = await createReadRelease(rig({ listing: secret }).config)();
    expect(JSON.stringify(listing)).not.toContain(secret);
  });
});

describe('the verifier gets a minimal environment', () => {
  const HOST_ENV = {
    PATH: '/usr/bin',
    HOME: '/root',
    TMPDIR: '/tmp',
    GH_TOKEN: 'token-value',
    ANTHROPIC_API_KEY: 'sk-model',
    GH_HOST: 'ghe.example',
    GH_ENTERPRISE_TOKEN: 'enterprise',
    NODE_OPTIONS: '--require /x.js',
    HTTPS_PROXY: 'http://proxy',
  };

  it('passes the listed variables and two fixed switches, nothing else', () => {
    expect(verifierEnvironment(HOST_ENV)).toEqual({
      PATH: '/usr/bin',
      HOME: '/root',
      TMPDIR: '/tmp',
      GH_TOKEN: 'token-value',
      GH_PROMPT_DISABLED: '1',
      GH_NO_UPDATE_NOTIFIER: '1',
    });
  });

  it('passes no variable at all when the caller gave no environment', () => {
    expect(verifierEnvironment({})).toEqual({
      GH_PROMPT_DISABLED: '1',
      GH_NO_UPDATE_NOTIFIER: '1',
    });
  });

  it('hands the child that environment and its deadline', async () => {
    const environment = { ...HOST_ENV, PATH: fakeGhDir() };
    const r = goodRig({ environment });
    await createReadRelease({ ...r.config, verifyTimeoutMs: 1234, fetchTimeoutMs: 99 })();
    expect(r.verified[0]?.options.env).toEqual(verifierEnvironment(environment));
    expect(r.verified[0]?.options.env).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(r.verified[0]?.options.timeoutMs).toBe(1234);
    expect(r.fetchOptions.every((o) => o.timeoutMs === 99)).toBe(true);
  });
});

describe('the default verifier is a real child, killed on its deadline', () => {
  /** A directory holding one executable `gh` that runs `body`. */
  async function fakeGh(body: string): Promise<string> {
    const dir = await temp();
    const file = join(dir, 'gh');
    await writeFile(file, `#!/bin/sh\n${body}\n`);
    await chmod(file, 0o755);
    return dir;
  }

  const verdict = (): string => JSON.stringify([verifiedRow('a', fastPredicate('a'))]);

  async function readWith(
    dir: string,
    timeoutMs = 5000,
    environment: Record<string, string> = { PATH: `${dir}:/usr/bin:/bin` }
  ): Promise<ReleaseReading> {
    const r = goodRig();
    return createReadRelease({
      fetchText: r.config.fetchText!,
      environment,
      verifyTimeoutMs: timeoutMs,
    })();
  }

  it('returns the release when the child verifies and prints the statement', async () => {
    const dir = await temp();
    await writeFile(join(dir, 'out.json'), verdict());
    const gh = await fakeGh(`cat ${join(dir, 'out.json')}`);
    expect((await readWith(gh)).status).toBe('release');
  });

  it('refuses a child that exits non-zero', async () => {
    const gh = await fakeGh('echo no >&2; exit 1');
    expect(refusal(await readWith(gh))).toBe('verify-failed');
  });

  it('refuses when no gh is on the verifier PATH', async () => {
    expect(refusal(await readWith('/nonexistent'))).toBe('verify-failed');
  });

  it('kills a child that outlives its deadline, and refuses', async () => {
    const dir = await temp();
    const pidFile = join(dir, 'pid');
    const gh = await fakeGh(`echo $$ > ${pidFile}\nexec sleep 30`);
    const started = Date.now();
    expect(refusal(await readWith(gh, 300))).toBe('verify-failed');
    expect(Date.now() - started).toBeLessThan(5000);
    const pid = Number((await readFile(pidFile, 'utf8')).trim());
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it('runs the child with exactly the environment it is given', async () => {
    const dir = await temp();
    const out = join(dir, 'env.txt');
    const gh = await fakeGh(`env > ${out}`);
    const environment = { PATH: `${gh}:/usr/bin:/bin`, HOME: '/h', ANTHROPIC_API_KEY: 'secret' };
    await readWith(gh, 5000, environment);
    const lines = (await readFile(out, 'utf8')).split('\n').filter((l) => l !== '');
    expect(lines.some((l) => l === 'HOME=/h')).toBe(true);
    expect(lines.some((l) => l.startsWith('ANTHROPIC_API_KEY='))).toBe(false);
  });

  it('refuses a child whose output is over the buffer, rather than judging half of it', async () => {
    const gh = await fakeGh('yes x | head -c 20000000');
    expect(refusal(await readWith(gh, 20000))).toBe('verify-failed');
  });
});

describe('the verifier runs only an allow-listed binary, by absolute path', () => {
  it('resolves gh to the absolute path it has on PATH', async () => {
    const dir = await temp();
    await writeFile(join(dir, 'gh'), '#!/bin/sh\n');
    await chmod(join(dir, 'gh'), 0o755);
    expect(resolveAllowedBinary('gh', dir)?.path).toBe(realpathSync(join(dir, 'gh')));
  });

  it('refuses any binary that is not on the allow-list, even one that is on PATH', async () => {
    const dir = await temp();
    await writeFile(join(dir, 'sh'), '#!/bin/sh\n');
    await chmod(join(dir, 'sh'), 0o755);
    expect(resolveAllowedBinary('sh', dir)).toBeUndefined();
  });

  it('ignores a relative PATH entry, so a binary in the working directory is never run', async () => {
    const dir = await temp();
    await writeFile(join(dir, 'gh'), '#!/bin/sh\n');
    await chmod(join(dir, 'gh'), 0o755);
    // A path that resolves from the working directory: only the isAbsolute check stops it.
    const relativeDir = relative(process.cwd(), dir);
    expect(relativeDir.startsWith('/')).toBe(false);
    expect(resolveAllowedBinary('gh', relativeDir)).toBeUndefined();
    expect(resolveAllowedBinary('gh', undefined)).toBeUndefined();
  });

  it('refuses the read when gh resolves to nothing, without running anything', async () => {
    const r = goodRig({ environment: { PATH: '/nonexistent' } });
    const reading = await createReadRelease(r.config)();
    expect(refusal(reading)).toBe('verify-failed');
    expect(r.verified).toHaveLength(0);
  });

  it('follows a symlink once and runs the file it names', async () => {
    const target = await temp();
    await writeFile(join(target, 'gh'), '#!/bin/sh\n');
    await chmod(join(target, 'gh'), 0o755);
    const link = await temp();
    await symlink(join(target, 'gh'), join(link, 'gh'));
    expect(resolveAllowedBinary('gh', link)?.path).toBe(realpathSync(join(target, 'gh')));
  });

  it('refuses a symlink whose target others can write', async () => {
    const target = await temp();
    await writeFile(join(target, 'gh'), '#!/bin/sh\n');
    await chmod(join(target, 'gh'), 0o777);
    const link = await temp();
    await symlink(join(target, 'gh'), join(link, 'gh'));
    expect(resolveAllowedBinary('gh', link)).toBeUndefined();
  });

  it('resolves gh when the reader is built, so a later PATH change cannot move the choice', async () => {
    const dir = await temp();
    await writeFile(join(dir, 'gh'), '#!/bin/sh\n');
    await chmod(join(dir, 'gh'), 0o755);
    const r = goodRig();
    const environment: Record<string, string> = { PATH: dir };
    const read = createReadRelease({ ...r.config, environment });
    environment.PATH = '/nonexistent';
    await read();
    expect(r.verified[0]?.binary).toBe(realpathSync(join(dir, 'gh')));
  });

  it('is not exported from the package index, only from its own module', async () => {
    const index = await readFile(
      join(dirname(fileURLToPath(import.meta.url)), '../../src/index.ts'),
      'utf8'
    );
    expect(index).not.toMatch(/runVerifierProcess|runNoShellProcess/);
  });
});

describe('a long release listing is read to its end', () => {
  const plainPage = (): string =>
    JSON.stringify(
      Array.from({ length: 100 }, (_, i) => ({
        tag_name: `v1.0.${i}`,
        draft: false,
        prerelease: false,
        published_at: '2026-11-01T00:00:00Z',
        assets: [],
      }))
    );

  it('finds the newest candidate on a later page, not "none"', async () => {
    const r = rig({
      listing: plainPage(),
      pageOf: (page) =>
        page === 2 ? JSON.stringify([candidateEntry('a', '2026-11-20T10:00:00Z')]) : plainPage(),
      assets: { a: JSON.stringify(fastPredicate('a')) },
      stdout: JSON.stringify([verifiedRow('a', fastPredicate('a'))]),
    });
    expect((await createReadRelease(r.config)()).status).toBe('release');
    expect(r.fetched).toContain(`${LISTING_BASE}&page=2`);
  });

  it('refuses rather than says none when the listing is longer than the pages it will read', async () => {
    const r = rig({ listing: plainPage(), pageOf: () => plainPage() });
    expect(refusal(await createReadRelease(r.config)())).toBe('listing-truncated');
    expect(r.verified).toHaveLength(0);
  });
});

describe('the default reader', () => {
  const opts = { timeoutMs: 1000, maxBytes: 100 };
  const textResponse = (body: string, status = 200): Response => new Response(body, { status });

  it('reads a 200 body as text', async () => {
    const read = createFetchText(async () => textResponse('hello'));
    expect(await read('https://example.test/x', opts)).toBe('hello');
  });

  it('refuses a URL that is not https, before any request', async () => {
    let called = false;
    const read = createFetchText(async () => {
      called = true;
      return textResponse('x');
    });
    await expect(read('http://example.test/x', opts)).rejects.toThrow('https');
    expect(called).toBe(false);
  });

  it('refuses any status other than 200, a missing body and an oversized body', async () => {
    await expect(
      createFetchText(async () => textResponse('x', 404))('https://example.test/x', opts)
    ).rejects.toThrow('404');
    await expect(
      createFetchText(async () => new Response(null, { status: 200 }))(
        'https://example.test/x',
        opts
      )
    ).rejects.toThrow('no body');
    await expect(
      createFetchText(async () => textResponse('y'.repeat(101)))('https://example.test/x', opts)
    ).rejects.toThrow('limit');
  });

  it('gives up at its deadline', async () => {
    const read = createFetchText(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        })
    );
    await expect(
      read('https://example.test/x', { timeoutMs: 20, maxBytes: 100 })
    ).rejects.toThrow();
  });
});
