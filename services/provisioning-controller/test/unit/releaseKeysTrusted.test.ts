import { generateKeyPairSync } from 'node:crypto';
import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadTrustedKeys, TrustedKeysError } from '../../src/releaseSource.js';

/**
 * Review of 9e2744d9 (workspace#6140): the trusted release keys are read through the trusted-file
 * check, like every other file the controller takes orders from. Red before that change: the key
 * file was read with a plain read, so a file another user could write was accepted.
 */
describe('loadTrustedKeys reads the key file through the trusted-file check', () => {
  const pem = generateKeyPairSync('ed25519')
    .publicKey.export({ type: 'spki', format: 'pem' })
    .toString();

  async function withDir(run: (dir: string) => Promise<void>): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), 'release-keys-'));
    try {
      await run(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  it('a key file only its owner can write is read: one key', async () => {
    await withDir(async (dir) => {
      const file = join(dir, 'keys.pem');
      await writeFile(file, pem);
      await chmod(file, 0o600);
      expect(await loadTrustedKeys(file)).toHaveLength(1);
    });
  });

  it('a key file other users can write is refused as unreadable, and its key is never used', async () => {
    await withDir(async (dir) => {
      const file = join(dir, 'keys.pem');
      await writeFile(file, pem);
      await chmod(file, 0o666);
      await expect(loadTrustedKeys(file)).rejects.toBeInstanceOf(TrustedKeysError);
      await expect(loadTrustedKeys(file)).rejects.toMatchObject({ reason: 'unreadable' });
    });
  });

  it('a key file that is a symbolic link is refused as unreadable', async () => {
    await withDir(async (dir) => {
      const file = join(dir, 'keys.pem');
      const link = join(dir, 'link.pem');
      await writeFile(file, pem);
      await chmod(file, 0o600);
      await symlink(file, link);
      await expect(loadTrustedKeys(link)).rejects.toMatchObject({ reason: 'unreadable' });
    });
  });
});
