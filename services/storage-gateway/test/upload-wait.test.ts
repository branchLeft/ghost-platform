import { request as httpRequest } from 'node:http';
import { describe, expect, it } from 'vitest';
import { MAX_WAITING_PER_TENANT } from '../src/upload-queue.js';
import {
  BUCKET,
  call,
  nextFolder,
  startRig,
  type HttpResult,
  type Minted,
  type Rig,
  type SignedCall,
} from './support/gateway-rig.js';

// A tenant at its per-tenant cap waits for a place rather than being refused
// at once. The wait is bounded in time and in the number waiting per tenant.

// The wait is injected short so the time-bound test does not sleep the service default.
const WAIT_MS = 1_000;
const OBJECT = (folder: string, name: string): string => `/${BUCKET}/${folder}/${name}`;
const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const ENV = {
  STORAGE_GATEWAY_MAX_CONCURRENT_UPLOADS: '4',
  STORAGE_GATEWAY_MAX_CONCURRENT_UPLOADS_PER_TENANT: '2',
};

async function upload(rig: Rig, tenant: Minted, name: string, size = 2000): Promise<SignedCall> {
  return rig.sign(tenant, {
    method: 'PUT',
    path: OBJECT(tenant.folder, name),
    body: 'u'.repeat(size),
  });
}

/** A signed upload that has sent half its body and holds the rest back, so it keeps its place. */
function holdUpload(rig: Rig, signed: SignedCall) {
  const half = Math.floor(signed.body.length / 2);
  const req = httpRequest({
    host: '127.0.0.1',
    port: rig.port,
    method: signed.method,
    path: signed.target,
    headers: signed.headers,
    agent: false,
  });
  const answer = new Promise<number>((resolve) => {
    req.on('error', () => resolve(0));
    req.on('response', (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
  });
  req.write(signed.body.slice(0, half));
  return {
    finish: () => {
      req.end(signed.body.slice(half));
      return answer;
    },
  };
}

/** Sends a full signed upload and records when its answer arrives. */
function timedSend(rig: Rig, signed: SignedCall) {
  const started = Date.now();
  const done: Promise<HttpResult & { elapsedMs: number }> = call(
    rig.port,
    signed.method,
    signed.target,
    signed.headers,
    signed.body
  ).then((r) => ({ ...r, elapsedMs: Date.now() - started }));
  return done;
}

function settledFlag<T>(promise: Promise<T>): () => boolean {
  let settled = false;
  void promise.then(() => {
    settled = true;
  });
  return () => settled;
}

describe('a tenant at its cap waits for a place', () => {
  it('a third upload waits, then succeeds once one of the tenant’s uploads finishes', async () => {
    const rig = await startRig({ env: ENV, uploadWaitMs: WAIT_MS });
    try {
      const a = await rig.mint(nextFolder(), 16);
      const held = [
        holdUpload(rig, await upload(rig, a, 'one.bin')),
        holdUpload(rig, await upload(rig, a, 'two.bin')),
      ];
      await pause(150);

      const third = timedSend(rig, await upload(rig, a, 'three.bin'));
      const isDone = settledFlag(third);
      await pause(300);
      expect(isDone()).toBe(false);

      expect(await held[0]?.finish()).toBe(200);
      const answer = await third;
      expect(answer.status).toBe(200);
      expect(await held[1]?.finish()).toBe(200);
    } finally {
      await rig.stop();
    }
  });

  it('a waiter past the number bound is refused at once, as before', async () => {
    const rig = await startRig({ env: ENV, uploadWaitMs: WAIT_MS });
    try {
      const a = await rig.mint(nextFolder(), 16);
      const held = [
        holdUpload(rig, await upload(rig, a, 'one.bin')),
        holdUpload(rig, await upload(rig, a, 'two.bin')),
      ];
      await pause(150);

      const waiters: Promise<HttpResult>[] = [];
      for (let i = 0; i < MAX_WAITING_PER_TENANT; i += 1) {
        const signed = await upload(rig, a, `w${i}.bin`);
        waiters.push(send(rig, signed).catch(() => ({ status: 0, headers: {}, text: '' })));
      }
      await pause(150);

      const started = Date.now();
      const over = await send(rig, await upload(rig, a, 'over.bin'));
      expect(Date.now() - started).toBeLessThan(1000);
      expect(over.status).toBe(503);
      expect(over.text).toContain('<Code>SlowDown</Code>');
      expect(rig.lines.join('\n')).toContain('"code":"tenant-upload-limit"');

      for (const h of held) expect(await h.finish()).toBe(200);
      await Promise.all(waiters);
    } finally {
      await rig.stop();
    }
  }, 30_000);

  it('a waiter past the time bound is refused as before, after about the bound', async () => {
    const rig = await startRig({ env: ENV, uploadWaitMs: WAIT_MS });
    try {
      const a = await rig.mint(nextFolder(), 16);
      const held = [
        holdUpload(rig, await upload(rig, a, 'one.bin')),
        holdUpload(rig, await upload(rig, a, 'two.bin')),
      ];
      await pause(150);

      const started = Date.now();
      const late = await send(rig, await upload(rig, a, 'late.bin'));
      const elapsed = Date.now() - started;
      expect(late.status).toBe(503);
      expect(late.text).toContain('<Code>SlowDown</Code>');
      expect(elapsed).toBeGreaterThanOrEqual(WAIT_MS - 100);
      expect(elapsed).toBeLessThan(WAIT_MS + 3000);

      for (const h of held) expect(await h.finish()).toBe(200);
    } finally {
      await rig.stop();
    }
  }, 30_000);

  it('another tenant is not delayed by this tenant’s waiter', async () => {
    const rig = await startRig({ env: ENV, uploadWaitMs: WAIT_MS });
    try {
      const a = await rig.mint(nextFolder(), 16);
      const b = await rig.mint(nextFolder(), 16);
      const held = [
        holdUpload(rig, await upload(rig, a, 'one.bin')),
        holdUpload(rig, await upload(rig, a, 'two.bin')),
      ];
      await pause(150);
      const waiter = timedSend(rig, await upload(rig, a, 'waiting.bin'));
      await pause(100);

      const mine = await timedSend(rig, await upload(rig, b, 'mine.bin'));
      expect(mine.status).toBe(200);
      expect(mine.elapsedMs).toBeLessThan(1000);

      for (const h of held) expect(await h.finish()).toBe(200);
      expect((await waiter).status).toBe(200);
    } finally {
      await rig.stop();
    }
  });

  it('a client that disconnects while waiting leaves no place taken', async () => {
    const rig = await startRig({ env: ENV, uploadWaitMs: WAIT_MS });
    try {
      const a = await rig.mint(nextFolder(), 16);
      const held = [
        holdUpload(rig, await upload(rig, a, 'one.bin')),
        holdUpload(rig, await upload(rig, a, 'two.bin')),
      ];
      await pause(150);

      const signed = await upload(rig, a, 'gone.bin');
      const req = httpRequest({
        host: '127.0.0.1',
        port: rig.port,
        method: signed.method,
        path: signed.target,
        headers: signed.headers,
        agent: false,
      });
      req.on('error', () => undefined);
      req.end(signed.body);
      await pause(150);
      req.destroy();
      await pause(150);

      for (const h of held) expect(await h.finish()).toBe(200);
      await pause(150);

      // Nothing leaked: the tenant holds its full share again.
      const again = [
        holdUpload(rig, await upload(rig, a, 'five.bin')),
        holdUpload(rig, await upload(rig, a, 'six.bin')),
      ];
      await pause(150);
      expect((await send(rig, await upload(rig, a, 'seven.bin'))).status).toBe(503);
      for (const h of again) expect(await h.finish()).toBe(200);
    } finally {
      await rig.stop();
    }
  });

  it('sends 100 Continue only once the waiting upload holds a place', async () => {
    const rig = await startRig({ env: ENV, uploadWaitMs: WAIT_MS });
    try {
      const a = await rig.mint(nextFolder(), 16);
      const held = [
        holdUpload(rig, await upload(rig, a, 'one.bin')),
        holdUpload(rig, await upload(rig, a, 'two.bin')),
      ];
      await pause(150);

      const signed = await rig.sign(a, {
        method: 'PUT',
        path: OBJECT(a.folder, 'expect.bin'),
        body: 'e'.repeat(2000),
        headers: { expect: '100-continue' },
      });
      let continued = false;
      const req = httpRequest({
        host: '127.0.0.1',
        port: rig.port,
        method: signed.method,
        path: signed.target,
        headers: signed.headers,
        agent: false,
      });
      const answer = new Promise<number>((resolve) => {
        req.on('error', () => resolve(0));
        req.on('response', (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        });
      });
      req.on('continue', () => {
        continued = true;
        req.end(signed.body);
      });
      await pause(300);
      expect(continued).toBe(false);

      expect(await held[0]?.finish()).toBe(200);
      expect(await answer).toBe(200);
      expect(continued).toBe(true);
      expect(await held[1]?.finish()).toBe(200);
    } finally {
      await rig.stop();
    }
  });
});

async function send(rig: Rig, signed: SignedCall): Promise<HttpResult> {
  return call(rig.port, signed.method, signed.target, signed.headers, signed.body || undefined);
}
