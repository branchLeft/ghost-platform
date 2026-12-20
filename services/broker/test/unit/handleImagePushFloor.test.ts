import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AuthDeps } from '../../src/auth.js';
import { handleImagePush, imagePushManifest, type ImagePushDeps } from '../../src/imagePush.js';
import { createInMemoryNonceStore } from '../../src/nonceStore.js';
import { generateTestKeyPair, signHeaders } from '../helpers/signer.js';

// The standalone receiver (handleImagePush, used by the host-side receiver): the image key is
// floored there too, the main key is not.
const TAR = Buffer.from('a small image stand-in');
const DIGEST = `sha256:${createHash('sha256').update(TAR).digest('hex')}`;
const SIZE = String(TAR.length);
const START_MS = 1_700_000_000_000;

describe('handleImagePush: the image-only key is floored, the main key is not', () => {
  let dir: string;
  let server: Server | undefined;
  let loads: string[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'handle-floor-'));
    loads = [];
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  function start(freeBytes: (dir: string) => Promise<number>) {
    const main = generateTestKeyPair();
    const image = generateTestKeyPair();
    const nowMs = () => START_MS;
    const auth: AuthDeps = {
      verifyKey: main.publicKeyRaw,
      imageVerifyKey: image.publicKeyRaw,
      replayWindowSeconds: 60,
      nonces: createInMemoryNonceStore(60_000),
      processStartSeconds: 0,
      nowMs,
    };
    const deps: ImagePushDeps = {
      loader: {
        load: async (path: string) => {
          loads.push(path);
          return { imageId: 'sha256:stub' };
        },
      },
      tmpDir: dir,
      maxBytes: 1024 * 1024,
      nowMs,
      log: () => undefined,
      minFreeBytes: 1000,
      freeBytes,
    };
    server = createServer((req, res) => {
      void handleImagePush(auth, deps, req, res);
    });
    return new Promise<{ main: typeof main; image: typeof image; url: string }>((resolve) => {
      server!.listen(0, '127.0.0.1', () => {
        const address = server!.address();
        const port = typeof address === 'object' && address ? address.port : 0;
        resolve({ main, image, url: `http://127.0.0.1:${port}/image` });
      });
    });
  }

  async function push(url: string, signer: Parameters<typeof signHeaders>[0]): Promise<Response> {
    const now = Math.floor(START_MS / 1000);
    const headers = signHeaders(signer, 'POST', '/image', imagePushManifest(DIGEST, SIZE), now);
    return fetch(url, {
      method: 'POST',
      headers: {
        ...headers,
        'X-Image-Digest': DIGEST,
        'X-Image-Size': SIZE,
        'Content-Type': 'application/octet-stream',
      },
      body: TAR,
    });
  }

  it('refuses an image-key push under the floor with 507, and loads nothing', async () => {
    const { image, url } = await start(async () => 1000);
    const res = await push(url, image);
    expect(res.status).toBe(507);
    expect(JSON.stringify(await res.json())).toContain('floor');
    expect(loads).toEqual([]);
  });

  it('refuses an image-key push when the free space cannot be read, by name', async () => {
    const { image, url } = await start(async () => {
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    });
    const res = await push(url, image);
    expect(res.status).toBe(507);
    expect(JSON.stringify(await res.json())).toContain('could not be read');
    expect(loads).toEqual([]);
  });

  it('loads a main-key push on the same low disk, as on main', async () => {
    const { main, url } = await start(async () => 1000);
    const res = await push(url, main);
    expect(res.status).toBe(200);
    expect(loads).toHaveLength(1);
  });
});
