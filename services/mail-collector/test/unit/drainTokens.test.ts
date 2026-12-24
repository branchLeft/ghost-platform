import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, symlink, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DrainTarget } from '../../src/descriptorTargets.js';
import { DrainTokenRefusedError, createDrainTokenSource } from '../../src/drainTokens.js';

const SHARED = 'shared-token-value-0123456789';
const HOST_TOKEN = randomBytes(24).toString('hex');

function tenant(id: string): DrainTarget {
  return { id, baseUrl: 'http://10.0.0.1:8080', route: 'mx1', sendingDomain: 'example.org' };
}

function demo(id: string): DrainTarget {
  return { id, baseUrl: 'http://10.0.0.1:8080', route: 'mx1', demo: true };
}

function sites(id: string): DrainTarget {
  return { id, baseUrl: 'http://10.0.0.1:8080', route: 'mx1', sitesParent: 'example.org' };
}

async function expectRefused(promise: Promise<string>, reason: string): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e
  );
  expect(error).toBeInstanceOf(DrainTokenRefusedError);
  expect((error as DrainTokenRefusedError).reason).toBe(reason);
  expect((error as Error).message).not.toContain(SHARED);
}

describe('drainTokens', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'drain-tokens-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  describe('with no token directory (as before)', () => {
    it('sends the shared token to a tenant host', async () => {
      const tokenFor = createDrainTokenSource({ sharedToken: SHARED });
      await expect(tokenFor(tenant('tenant-a'))).resolves.toBe(SHARED);
    });

    it('never sends the shared token to a sites host', async () => {
      const tokenFor = createDrainTokenSource({ sharedToken: SHARED });
      await expectRefused(tokenFor(sites('many-sites')), 'sites-host-no-shared-token');
    });
  });

  describe('reading a host token file', () => {
    it('uses the file for the host, read on each call', async () => {
      await writeFile(path.join(dir, 'tenant-a'), `${HOST_TOKEN}\n`);
      const tokenFor = createDrainTokenSource({ dir, sharedToken: SHARED });
      await expect(tokenFor(tenant('tenant-a'))).resolves.toBe(HOST_TOKEN);

      await writeFile(path.join(dir, 'tenant-a'), 'rotated-token-value-0123456789');
      await expect(tokenFor(tenant('tenant-a'))).resolves.toBe('rotated-token-value-0123456789');
    });

    it('keeps a token file without a trailing newline', async () => {
      await writeFile(path.join(dir, 'tenant-a'), HOST_TOKEN);
      const tokenFor = createDrainTokenSource({ dir, sharedToken: SHARED });
      await expect(tokenFor(tenant('tenant-a'))).resolves.toBe(HOST_TOKEN);
    });

    it('sends the shared token to a demo host with no file', async () => {
      const tokenFor = createDrainTokenSource({ dir, sharedToken: SHARED });
      await expect(tokenFor(demo('demo-a'))).resolves.toBe(SHARED);
    });

    it('holds a demo host with no file when there is no shared token', async () => {
      const tokenFor = createDrainTokenSource({ dir });
      await expectRefused(tokenFor(demo('demo-a')), 'no-token-file');
    });

    it('holds a tenant host with no file rather than sending the shared token', async () => {
      const tokenFor = createDrainTokenSource({ dir, sharedToken: SHARED });
      await expectRefused(tokenFor(tenant('tenant-a')), 'no-token-file');
    });

    it('holds a sites host with no file and never sends the shared token', async () => {
      const tokenFor = createDrainTokenSource({ dir, sharedToken: SHARED });
      await expectRefused(tokenFor(sites('many-sites')), 'no-token-file');
    });

    it('a sites host with a file uses the file', async () => {
      await writeFile(path.join(dir, 'many-sites'), HOST_TOKEN);
      const tokenFor = createDrainTokenSource({ dir, sharedToken: SHARED });
      await expect(tokenFor(sites('many-sites'))).resolves.toBe(HOST_TOKEN);
    });
  });

  describe('a token file that is there but unusable is never replaced', () => {
    it.each([
      ['an empty file', '', 'token-file-empty'],
      ['only a newline', '\n', 'token-file-empty'],
      ['two trailing newlines', `${HOST_TOKEN}\n\n`, 'token-file-malformed'],
      ['a value with a space', 'two words value 0123456789', 'token-file-malformed'],
      ['a value shorter than 16 bytes', 'short', 'token-file-malformed'],
      ['a value over 256 bytes', 'x'.repeat(300), 'token-file-too-long'],
    ])('%s holds a demo host, with the shared token set', async (_label, content, reason) => {
      await writeFile(path.join(dir, 'demo-a'), content);
      const tokenFor = createDrainTokenSource({ dir, sharedToken: SHARED });
      await expectRefused(tokenFor(demo('demo-a')), reason);
    });

    it('an empty file holds a tenant host too', async () => {
      await writeFile(path.join(dir, 'tenant-a'), '');
      const tokenFor = createDrainTokenSource({ dir, sharedToken: SHARED });
      await expectRefused(tokenFor(tenant('tenant-a')), 'token-file-empty');
    });
  });

  describe('the slug is checked before any path is built', () => {
    it('refuses a traversal slug and never reads the file it points at', async () => {
      // A valid-looking token one level above the token directory.
      await writeFile(path.join(dir, 'outside'), HOST_TOKEN);
      await mkdir(path.join(dir, 'tokens'));
      const tokenFor = createDrainTokenSource({
        dir: path.join(dir, 'tokens'),
        sharedToken: SHARED,
      });
      await expectRefused(tokenFor(tenant('../outside')), 'slug-not-plain');
    });

    it.each(['a/b', '..', 'Upper', '-lead', 'trail-', ''])('refuses slug %j', async (slug) => {
      await mkdir(path.join(dir, 'tokens'));
      const tokenFor = createDrainTokenSource({
        dir: path.join(dir, 'tokens'),
        sharedToken: SHARED,
      });
      await expectRefused(tokenFor(demo(slug)), 'slug-not-plain');
    });

    it('refuses a symbolic link out of the directory', async () => {
      const tokens = path.join(dir, 'tokens');
      await mkdir(tokens);
      const target = path.join(dir, 'elsewhere');
      await writeFile(target, HOST_TOKEN);
      await symlink(target, path.join(tokens, 'tenant-a'));
      const tokenFor = createDrainTokenSource({ dir: tokens, sharedToken: SHARED });
      await expectRefused(tokenFor(tenant('tenant-a')), 'token-file-not-regular');
    });

    it('refuses a directory where the file should be', async () => {
      const tokens = path.join(dir, 'tokens');
      await mkdir(path.join(tokens, 'tenant-a'), { recursive: true });
      const tokenFor = createDrainTokenSource({ dir: tokens, sharedToken: SHARED });
      await expectRefused(tokenFor(tenant('tenant-a')), 'token-file-not-regular');
    });
  });
});
