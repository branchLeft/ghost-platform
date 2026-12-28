import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { imagePushManifest } from '../../src/imagePush.js';
import { generateTestKeyPair, signHeaders } from '../helpers/signer.js';
import { startTestBroker, type TestBroker } from '../helpers/testBroker.js';

const TAR = Buffer.from('a small image stand-in');
const DIGEST = `sha256:${createHash('sha256').update(TAR).digest('hex')}`;
const SIZE = String(TAR.length);

describe('the image-only key (ops1 pushes images, nothing else)', () => {
  let broker: TestBroker | undefined;

  afterEach(async () => {
    await broker?.close();
    broker = undefined;
  });

  it('GREEN: a POST /image signed with the image key is loaded', async () => {
    const imageKey = generateTestKeyPair();
    broker = await startTestBroker({ imageKey: imageKey.publicKeyRaw });
    const now = Math.floor(broker.nowMs() / 1000);
    const headers = signHeaders(imageKey, 'POST', '/image', imagePushManifest(DIGEST, SIZE), now);
    const res = await fetch(`${broker.baseUrl}/image`, {
      method: 'POST',
      headers: {
        ...headers,
        'X-Image-Digest': DIGEST,
        'X-Image-Size': SIZE,
        'Content-Type': 'application/octet-stream',
      },
      body: TAR,
    });
    expect(res.status).toBe(200);
    expect(broker.imageLoader.calls).toHaveLength(1);
  });

  it('the broker key still pushes images', async () => {
    const imageKey = generateTestKeyPair();
    broker = await startTestBroker({ imageKey: imageKey.publicKeyRaw });
    const headers = broker.signImagePushHeaders(DIGEST, SIZE);
    const res = await fetch(`${broker.baseUrl}/image`, {
      method: 'POST',
      headers: {
        ...headers,
        'X-Image-Digest': DIGEST,
        'X-Image-Size': SIZE,
        'Content-Type': 'application/octet-stream',
      },
      body: TAR,
    });
    expect(res.status).toBe(200);
  });

  it('RED-GUARD: the image key is refused on every other route, so it cannot make or reset a demo', async () => {
    const imageKey = generateTestKeyPair();
    broker = await startTestBroker({ imageKey: imageKey.publicKeyRaw });
    const body = Buffer.from('{}');
    for (const path of ['/reconcile', '/reset']) {
      const now = Math.floor(broker.nowMs() / 1000);
      const headers = signHeaders(imageKey, 'POST', path, body, now);
      const res = await fetch(`${broker.baseUrl}${path}`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body,
      });
      expect(res.status, path).toBe(401);
    }
  });

  it('RED-GUARD: a signature from an unknown key is refused on /image', async () => {
    broker = await startTestBroker({ imageKey: generateTestKeyPair().publicKeyRaw });
    const stranger = generateTestKeyPair();
    const now = Math.floor(broker.nowMs() / 1000);
    const headers = signHeaders(stranger, 'POST', '/image', imagePushManifest(DIGEST, SIZE), now);
    const res = await fetch(`${broker.baseUrl}/image`, {
      method: 'POST',
      headers: {
        ...headers,
        'X-Image-Digest': DIGEST,
        'X-Image-Size': SIZE,
        'Content-Type': 'application/octet-stream',
      },
      body: TAR,
    });
    expect(res.status).toBe(401);
    expect(broker.imageLoader.calls).toHaveLength(0);
  });

  it('RED-GUARD: an image-key push under the free-space floor is refused by name (507)', async () => {
    const imageKey = generateTestKeyPair();
    broker = await startTestBroker({
      imageKey: imageKey.publicKeyRaw,
      wrapDeps: (deps) => ({
        ...deps,
        imagePush: { ...deps.imagePush, minFreeBytes: 1000, freeBytes: async () => 1000 },
      }),
    });
    const now = Math.floor(broker.nowMs() / 1000);
    const headers = signHeaders(imageKey, 'POST', '/image', imagePushManifest(DIGEST, SIZE), now);
    const res = await fetch(`${broker.baseUrl}/image`, {
      method: 'POST',
      headers: {
        ...headers,
        'X-Image-Digest': DIGEST,
        'X-Image-Size': SIZE,
        'Content-Type': 'application/octet-stream',
      },
      body: TAR,
    });
    expect(res.status).toBe(507);
    expect(broker.imageLoader.calls).toHaveLength(0);
  });

  it('the main key is not floored: the same low disk still takes its push (as on main)', async () => {
    broker = await startTestBroker({
      imageKey: generateTestKeyPair().publicKeyRaw,
      wrapDeps: (deps) => ({
        ...deps,
        imagePush: { ...deps.imagePush, minFreeBytes: 1000, freeBytes: async () => 1000 },
      }),
    });
    const headers = broker.signImagePushHeaders(DIGEST, SIZE);
    const res = await fetch(`${broker.baseUrl}/image`, {
      method: 'POST',
      headers: {
        ...headers,
        'X-Image-Digest': DIGEST,
        'X-Image-Size': SIZE,
        'Content-Type': 'application/octet-stream',
      },
      body: TAR,
    });
    expect(res.status).toBe(200);
  });
});
