/**
 * The broker's free-space read, run the way the broker's unit runs it: as its uid, in a read-only
 * root filesystem (ProtectSystem=strict), with a private /tmp (PrivateTmp) and no network
 * (IPAddressDeny). Directories of root at mode 0710 and 0700 must still answer statfs, while a
 * readdir of the same directories is refused: the floor needs only search on the parents.
 *
 * Needs Docker and an image with Node (BROKER_PROBE_IMAGE, e.g. a local ghost-platform image).
 * Skipped when either is absent, so CI without Docker skips it rather than passing.
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const IMAGE = process.env.BROKER_PROBE_IMAGE ?? '';
const BROKER_UID = '10001';

async function dockerAvailable(): Promise<boolean> {
  if (IMAGE === '') return false;
  try {
    await run('docker', ['info', '--format', '{{.ServerVersion}}']);
    return true;
  } catch {
    return false;
  }
}

const available = await dockerAvailable();

describe.skipIf(!available)('statfs as the broker uid under the unit sandbox', () => {
  it('reads the free space of a 0710 and a 0700 root directory, and refuses readdir on them', async () => {
    const volume = `statfs-probe-${randomUUID()}`;
    const sandbox = ['--rm', '--network', 'none', '--read-only', '--tmpfs', '/tmp'];
    const mount = ['-v', `${volume}:/srv/lab`, '-v', `${join(here)}:/probe:ro`];
    const setup = [
      'set -eu;',
      'mkdir -p /srv/lab/d0710 /srv/lab/d0700 /srv/lab/d0755;',
      'chown root:root /srv/lab /srv/lab/d0710 /srv/lab/d0700 /srv/lab/d0755;',
      'chmod 0755 /srv/lab; chmod 0710 /srv/lab/d0710;',
      'chmod 0700 /srv/lab/d0700; chmod 0755 /srv/lab/d0755',
    ].join(' ');
    try {
      await run('docker', ['volume', 'create', volume]);
      await run('docker', [
        'run',
        ...sandbox,
        '--user',
        'root',
        ...mount,
        '--entrypoint',
        'sh',
        IMAGE,
        '-c',
        setup,
      ]);
      const { stdout } = await run('docker', [
        'run',
        ...sandbox,
        '--user',
        `${BROKER_UID}:${BROKER_UID}`,
        ...mount,
        '--entrypoint',
        'node',
        IMAGE,
        '/probe/statfs_probe.mjs',
        '/srv/lab/d0710',
        '/srv/lab/d0700',
        '/srv/lab/d0755',
      ]);
      const rows = stdout
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const byPath = new Map(rows.map((row) => [row.path, row]));

      for (const path of ['/srv/lab/d0710', '/srv/lab/d0700']) {
        expect(byPath.get(path)?.statfs, path).toBe('ok');
        expect(byPath.get(path)?.readdir, path).toBe('EACCES');
      }
      expect(byPath.get('/srv/lab/d0755')?.statfs).toBe('ok');
    } finally {
      await run('docker', ['volume', 'rm', '-f', volume]).catch(() => undefined);
    }
  }, 120_000);
});
