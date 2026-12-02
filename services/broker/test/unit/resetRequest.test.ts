import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { checkRequest, nonceLifetimeMs } from '../../src/auth.js';
import { createInMemoryNonceStore } from '../../src/nonceStore.js';
import {
  RESET_PATH,
  resetCliInput,
  resetExitCode,
  sendSignedReset,
  signedResetRequest,
} from '../../src/resetRequest.js';
import { verifySignature } from '../../src/signing.js';
import { generateTestKeyPair, type TestKeyPair } from '../helpers/signer.js';

/**
 * A stand-in for the broker's /reset front door. It runs the broker's own
 * checkRequest (format, window, verifySignature, nonce) on the raw body and
 * answers 200 when that passes, 403 with the refusal code when it does not.
 */
function startResetVerifier(publicKeyRaw: Buffer): Promise<{
  server: Server;
  baseUrl: string;
  hits: () => number;
}> {
  const nonces = createInMemoryNonceStore(nonceLifetimeMs(60));
  let hits = 0;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      hits += 1;
      const checked = checkRequest(
        {
          verifyKey: publicKeyRaw,
          replayWindowSeconds: 60,
          nonces,
          processStartSeconds: 0,
          nowMs: () => Date.now(),
        },
        req.method ?? '',
        req.url ?? '',
        {
          timestamp: req.headers['x-broker-timestamp'] as string | undefined,
          nonce: req.headers['x-broker-nonce'] as string | undefined,
          signature: req.headers['x-broker-signature'] as string | undefined,
        },
        Buffer.concat(chunks)
      );
      res.writeHead(checked.ok ? 200 : 403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(checked.ok ? { slot: '0', phase: 'free' } : { reason: checked.code }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, baseUrl: `http://127.0.0.1:${port}`, hits: () => hits });
    });
  });
}

const servers: Server[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
  }
});

async function verifier(keys: TestKeyPair) {
  const started = await startResetVerifier(keys.publicKeyRaw);
  servers.push(started.server);
  return started;
}

describe('signedResetRequest', () => {
  it('signs the exact body bytes for POST /reset, verifiable with the broker verifySignature', () => {
    const keys = generateTestKeyPair();
    const req = signedResetRequest({
      slot: '0',
      privateKeyRaw: keys.privateKeyRaw,
      nowSeconds: 1_800_000_000,
      nonce: 'n'.repeat(32),
    });
    expect(RESET_PATH).toBe('/reset');
    expect(JSON.parse(req.body.toString('utf8'))).toEqual({ slot: '0' });
    expect(
      verifySignature(
        keys.publicKeyRaw,
        'POST',
        RESET_PATH,
        req.headers['X-Broker-Timestamp'] as string,
        req.headers['X-Broker-Nonce'] as string,
        req.body,
        req.headers['X-Broker-Signature'] as string
      )
    ).toBe(true);
  });
});

describe('sendSignedReset against the broker verifier', () => {
  it('is accepted by the broker checks and answers 200 with the body', async () => {
    const keys = generateTestKeyPair();
    const { baseUrl } = await verifier(keys);
    const reply = await sendSignedReset(
      { baseUrl, privateKeyPath: '/unused', slot: '0' },
      keys.privateKeyRaw
    );
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.body)).toEqual({ slot: '0', phase: 'free' });
    expect(resetExitCode(reply.status)).toBe(0);
  });

  it('is refused when signed with a key the broker does not hold', async () => {
    const keys = generateTestKeyPair();
    const wrong = generateTestKeyPair();
    const { baseUrl } = await verifier(keys);
    const reply = await sendSignedReset(
      { baseUrl, privateKeyPath: '/unused', slot: '0' },
      wrong.privateKeyRaw
    );
    expect(reply.status).toBe(403);
    expect(JSON.parse(reply.body)).toEqual({ reason: 'signature' });
    expect(resetExitCode(reply.status)).toBe(1);
  });
});

describe('resetCliInput', () => {
  const good = { BROKER_BASE_URL: 'http://127.0.0.1:8090', PUSH_KEY_PATH: '/k', SLOT: '0' };

  it('accepts a complete environment', () => {
    expect(resetCliInput(good)).toEqual({
      baseUrl: 'http://127.0.0.1:8090',
      privateKeyPath: '/k',
      slot: '0',
    });
  });

  it('names a missing variable', () => {
    expect(() => resetCliInput({ ...good, SLOT: '' })).toThrow('SLOT is not set');
    expect(() => resetCliInput({ ...good, PUSH_KEY_PATH: undefined })).toThrow(
      'PUSH_KEY_PATH is not set'
    );
  });

  it('refuses a malformed base URL or a non-http scheme', () => {
    expect(() => resetCliInput({ ...good, BROKER_BASE_URL: 'not a url' })).toThrow(
      'BROKER_BASE_URL is not a URL'
    );
    expect(() => resetCliInput({ ...good, BROKER_BASE_URL: 'ftp://127.0.0.1' })).toThrow(
      'must be http or https'
    );
  });

  it('refuses a bad SLOT before any request is sent', async () => {
    const keys = generateTestKeyPair();
    const { baseUrl, hits } = await verifier(keys);
    for (const slot of ['Bad_Slot', '-zero', 'a'.repeat(64)]) {
      expect(() => resetCliInput({ ...good, BROKER_BASE_URL: baseUrl, SLOT: slot })).toThrow(
        'SLOT is not a valid slot name'
      );
    }
    expect(hits()).toBe(0);
  });
});
