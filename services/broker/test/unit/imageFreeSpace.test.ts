import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { receiveImage, type ImageLoader, type ImagePushDeps } from '../../src/imagePush.js';

function digestOf(buf: Buffer): string {
  return `sha256:${createHash('sha256').update(buf).digest('hex')}`;
}

function fakeReq(bytes: Buffer): IncomingMessage {
  return Readable.from([bytes]) as unknown as IncomingMessage;
}

describe('receiveImage: free-space floor (small limits, no real disk)', () => {
  let tmpDir: string;
  let loads: string[];

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'imgfree-'));
    loads = [];
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function deps(freeBytes: number, minFreeBytes: number, storeFree?: number): ImagePushDeps {
    const loader: ImageLoader = {
      load: async (path: string) => {
        loads.push(path);
        return { imageId: 'sha256:stub' };
      },
    };
    return {
      loader,
      tmpDir,
      maxBytes: 10_000,
      nowMs: () => 0,
      log: () => undefined,
      minFreeBytes,
      storeDir: '/var/lib/docker',
      freeBytes: async (dir: string) =>
        dir === '/var/lib/docker' && storeFree !== undefined ? storeFree : freeBytes,
    };
  }

  it('REFUSES with 507 when the Docker store, not the spool, is the disk that would fall under the floor', async () => {
    const bytes = Buffer.alloc(600, 3);
    const res = await receiveImage(deps(10_000, 1000, 1500), fakeReq(bytes), {
      digest: digestOf(bytes),
      declaredBytes: bytes.length,
    });

    expect(res.status).toBe(507);
    expect(loads).toHaveLength(0);
  });

  it('REFUSES with 507 when the free space after the image would fall under the floor', async () => {
    const bytes = Buffer.alloc(600, 1);
    const res = await receiveImage(deps(1500, 1000), fakeReq(bytes), {
      digest: digestOf(bytes),
      declaredBytes: bytes.length,
    });

    expect(res.status).toBe(507);
    expect(JSON.stringify(res.body)).toContain('floor');
    expect(loads).toHaveLength(0);
    expect(await readdir(tmpDir)).toEqual([]);
  });

  it('ACCEPTS when the free space after the image stays at or above the floor', async () => {
    const bytes = Buffer.alloc(400, 2);
    const res = await receiveImage(deps(1500, 1000), fakeReq(bytes), {
      digest: digestOf(bytes),
      declaredBytes: bytes.length,
    });

    expect(res.status).toBe(200);
    expect(loads).toHaveLength(1);
  });
});
