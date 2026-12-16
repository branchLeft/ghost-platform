/**
 * The bundle's launcher, run as the role runs it: the compiled controller is
 * packed by release/pack_bundle.py, unpacked the way the role unpacks it, and the
 * packed `bin/ring-controller` is started with the host's environment. A valid
 * host configuration must end in EXIT_NOTHING_RUN naming the unwired adapters;
 * a missing input must end in EXIT_CONFIG naming the input. The stub this test
 * replaces exited 69 for both, so the second case is the one it fails.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeTempDir } from '../../src/atomicFile.js';
import {
  EXIT_CONFIG,
  EXIT_NOTHING_RUN,
  HOST_CREDENTIALS_DIR,
  HOST_KEY_NAME,
  HOST_PUBLIC_KEY_FILE,
  HOST_STATE_DIR,
  UNWIRED_ADAPTERS,
} from '../../src/hostEntry.js';
import { removeAll } from './helpers/chainFixtures.js';
import { makeKeyFiles } from './helpers/keyFiles.js';

const packageDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const launcherSource = join(packageDir, 'release', 'bin', 'ring-controller');
const packScript = join(packageDir, 'release', 'pack_bundle.py');

let work = '';
let binary = '';

beforeAll(async () => {
  work = await makeTempDir('ring-controller-launcher-');
  const dist = join(work, 'dist');
  const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');
  await mkdir(dist, { recursive: true });
  execFileSync(
    process.execPath,
    [tsc, '-p', join(packageDir, 'tsconfig.build.json'), '--outDir', dist],
    { cwd: packageDir, stdio: 'pipe' }
  );
  const out = join(work, 'out');
  execFileSync(
    'python3',
    [packScript, '--dist', dist, '--launcher', launcherSource, '--version', '0.0.0', '--out', out],
    { stdio: 'pipe' }
  );
  const current = join(work, 'current');
  await mkdir(current, { recursive: true });
  execFileSync('tar', ['-xzf', join(out, 'ring-controller-bundle-0.0.0.tgz'), '-C', current], {
    stdio: 'pipe',
  });
  binary = join(current, 'bin', 'ring-controller');
}, 180_000);

afterAll(async () => {
  await removeAll([work]);
});

/** The host's environment with PATH only: nothing the role does not set. */
function bareEnv(): Record<string, string> {
  return { PATH: process.env.PATH ?? '/usr/bin:/bin' };
}

describe('the packed bundle launcher', () => {
  it('exits EXIT_NOTHING_RUN, naming every unwired adapter, when the host config is valid', async () => {
    const keyDir = await makeTempDir('ring-controller-launcher-keys-');
    try {
      const made = await makeKeyFiles(keyDir);
      const env = {
        ...bareEnv(),
        [HOST_STATE_DIR]: join(keyDir, 'state'),
        [HOST_KEY_NAME]: 'record-signing.pem',
        [HOST_CREDENTIALS_DIR]: keyDir,
        [HOST_PUBLIC_KEY_FILE]: made.publicPath,
      };
      const run = spawnSync(binary, [], { env, encoding: 'utf8' });
      expect(run.status).toBe(EXIT_NOTHING_RUN);
      for (const adapter of UNWIRED_ADAPTERS) expect(run.stderr).toContain(adapter);
    } finally {
      await rm(keyDir, { recursive: true, force: true });
    }
  });

  it('exits EXIT_CONFIG, naming the missing input, when the host config is absent', () => {
    const run = spawnSync(binary, [], { env: bareEnv(), encoding: 'utf8' });
    expect(run.status).toBe(EXIT_CONFIG);
    expect(run.stderr).toContain(HOST_STATE_DIR);
  });
});
