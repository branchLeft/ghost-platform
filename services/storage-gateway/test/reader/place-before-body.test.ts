import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createReaderServer, type FingerprintSource } from '../../src/reader/server.js';
import type { FingerprintOutcome } from '../../src/reader/fingerprint-pool.js';

// A place is taken before the body is read (review Medium 9): with no place free, the reader
// answers busy at once and reads no bytes of the file.

let dir = '';
let server: ReturnType<typeof createReaderServer> | undefined;
afterEach(async () => {
  await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
  server = undefined;
  if (dir !== '') await rm(dir, { recursive: true, force: true });
  dir = '';
});

describe('the reader asks for a place before it reads the body', () => {
  it('answers busy without calling the pool when no place is free', async () => {
    dir = await mkdtemp(join(tmpdir(), 'reader-place-'));
    const path = join(dir, 'r.sock');
    const fingerprint = vi.fn(async (): Promise<FingerprintOutcome> => ({
      ok: true,
      prints: [{ hash: 'LEsRNAAAggBVSyxLETSCABE0LEsRNFVLETQsS14BETQ=', quality: 1 }],
    }));
    const pool: FingerprintSource = { fingerprint, hasPlace: () => false };
    server = createReaderServer({ pool, maxBytes: 1024, selfTest: async () => true });
    await new Promise<void>((done) => server?.listen(path, () => done()));
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(
        {
          socketPath: path,
          method: 'POST',
          path: '/v1/fingerprints',
          headers: { 'content-length': '10' },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        }
      );
      req.on('error', reject);
      req.end(Buffer.alloc(10, 0x41));
    });
    expect(status).toBe(503);
    expect(fingerprint).not.toHaveBeenCalled();
  });
});
