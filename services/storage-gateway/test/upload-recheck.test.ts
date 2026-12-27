import { request as httpRequest } from 'node:http';
import { describe, expect, it } from 'vitest';
import type { TenantLimits } from '../src/limits/index.js';
import { refusal } from '../src/refusal.js';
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

// A request that waited for a place is asked again once it holds one: a
// credential disabled, or writes switched off, while it waited is refused as
// if it had arrived then. The wait spends no rate allowance a second time.

const WAIT_MS = 5_000;
const ENV = {
  STORAGE_GATEWAY_MAX_CONCURRENT_UPLOADS: '4',
  STORAGE_GATEWAY_MAX_CONCURRENT_UPLOADS_PER_TENANT: '2',
};
const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const OBJECT = (folder: string, name: string): string => `/${BUCKET}/${folder}/${name}`;

async function upload(rig: Rig, tenant: Minted, name: string): Promise<SignedCall> {
  return rig.sign(tenant, {
    method: 'PUT',
    path: OBJECT(tenant.folder, name),
    body: 'u'.repeat(2000),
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

async function send(rig: Rig, signed: SignedCall): Promise<HttpResult> {
  return call(rig.port, signed.method, signed.target, signed.headers, signed.body);
}

describe('a waiter is asked again once it holds a place', () => {
  it('is refused, and writes nothing, when its credential is disabled while it waits', async () => {
    const rig = await startRig({ env: ENV, uploadWaitMs: WAIT_MS });
    try {
      const a = await rig.mint(nextFolder(), 16);
      const held = [
        holdUpload(rig, await upload(rig, a, 'one.bin')),
        holdUpload(rig, await upload(rig, a, 'two.bin')),
      ];
      await pause(150);

      const third = send(rig, await upload(rig, a, 'three.bin'));
      await pause(200);
      expect(await rig.disable(a.keyId)).toBe(200);
      expect(await held[0]?.finish()).toBe(200);

      const answer = await third;
      expect(answer.status).toBe(refusal('credential-not-active').status);
      expect(answer.text).toContain('<Code>AccessDenied</Code>');
      expect(rig.upstream.seen.some((s) => s.url.includes('three.bin'))).toBe(false);
      expect(await held[1]?.finish()).toBe(200);
    } finally {
      await rig.stop();
    }
  }, 30_000);

  it('is refused, and writes nothing, when writes are switched off while it waits; the rate gate is asked once per request', async () => {
    let blocked = false;
    let gateChecks = 0;
    const limits = {
      check: () => {
        gateChecks += 1;
        return { ok: true as const };
      },
      writesOpen: () =>
        blocked
          ? { ok: false as const, refusal: refusal('writes-disabled') }
          : { ok: true as const },
    } as TenantLimits;
    const rig = await startRig({ env: ENV, uploadWaitMs: WAIT_MS, limits });
    try {
      const a = await rig.mint(nextFolder(), 16);
      const held = [
        holdUpload(rig, await upload(rig, a, 'one.bin')),
        holdUpload(rig, await upload(rig, a, 'two.bin')),
      ];
      await pause(150);

      const third = send(rig, await upload(rig, a, 'three.bin'));
      await pause(200);
      blocked = true;
      expect(await held[0]?.finish()).toBe(200);

      const answer = await third;
      expect(answer.status).toBe(refusal('writes-disabled').status);
      expect(rig.upstream.seen.some((s) => s.url.includes('three.bin'))).toBe(false);
      expect(await held[1]?.finish()).toBe(200);
      // Three requests were admitted to the gate; the re-check spent no second allowance.
      expect(gateChecks).toBe(3);
    } finally {
      await rig.stop();
    }
  }, 30_000);
});
