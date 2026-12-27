import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createFingerprintPool } from '../../src/reader/fingerprint-pool.js';
import { createReaderServer, listenAt, selfTestSource } from '../../src/reader/server.js';

// The reader's socket is readable and writable by its group, so the gateway, a different user,
// can connect (review Medium 6). The program sets the mode itself, after it listens.

let dir = '';
let server: ReturnType<typeof createReaderServer> | undefined;
afterEach(async () => {
  await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
  server = undefined;
  if (dir !== '') await rm(dir, { recursive: true, force: true });
  dir = '';
});

describe('the reader socket', () => {
  it('is mode 0660 once the reader listens', async () => {
    dir = await mkdtemp(join(tmpdir(), 'reader-mode-'));
    const path = join(dir, 'reader.sock');
    const pool = createFingerprintPool({ childEntry: '-e', childExecArgv: [], childArgs: ['0'] });
    server = createReaderServer({
      pool,
      maxBytes: 1024,
      selfTest: selfTestSource(pool, Buffer.from('x')),
    });
    await listenAt(server, path);
    expect((await stat(path)).mode & 0o777).toBe(0o660);
    pool.close();
  });
});
