import { createPrivateKey, createPublicKey, randomBytes, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { BrokerAddressError, createBrokerDrainClient } from '../../src/brokerDrainClient.js';

// Against the routes of ghost-platform#1535 at 1f54b355: `POST /demo-drain` and `/demo-undrain`
// take { slot (0 to 5), hostname, promotionId }, signed with Ed25519 over METHOD, PATH, timestamp,
// nonce and the raw body. Answers: 200 drained / released, 503 unconfirmed, 409 with a reason
// (`locked`, `wrong-demo`, `drained-otherwise`, `drained-by-other`, `held-evidence`, `not-running`).

const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const KEY_BYTES = randomBytes(32);
const publicKey = createPublicKey(
  createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, KEY_BYTES]), format: 'der', type: 'pkcs8' })
);

interface Seen {
  path: string;
  body: Record<string, unknown>;
  signatureOk: boolean;
  nonce: string;
}

type Answer = { status: number; json?: unknown } | 'down';

function broker(answer: (path: string, body: Record<string, unknown>) => Answer) {
  const seen: Seen[] = [];
  let tick = 0;
  const fetch = (async (url: string, init: NonNullable<Parameters<typeof globalThis.fetch>[1]>) => {
    const path = new URL(url).pathname;
    const headers = init.headers as Record<string, string>;
    const raw = Buffer.from(init.body as Buffer);
    const payload = Buffer.concat([
      Buffer.from(
        `POST\n${path}\n${headers['X-Broker-Timestamp']}\n${headers['X-Broker-Nonce']}\n`
      ),
      raw,
    ]);
    const signatureOk = verify(
      null,
      payload,
      publicKey,
      Buffer.from(headers['X-Broker-Signature'] ?? '', 'base64')
    );
    const body = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
    seen.push({ path, body, signatureOk, nonce: headers['X-Broker-Nonce'] ?? '' });
    const reply = answer(path, body);
    if (reply === 'down') throw new Error('unreachable');
    return new Response(JSON.stringify(reply.json ?? {}), { status: reply.status });
  }) as unknown as typeof globalThis.fetch;
  const client = createBrokerDrainClient({
    baseUrl: 'http://127.0.0.1:9',
    privateKeyRaw: KEY_BYTES,
    fetch,
    nowSeconds: () => 1_800_000_000 + tick++,
  });
  return { client, seen };
}

describe('the broker drain client', () => {
  it('sends the slot, the hostname and the promotion, signed, with a fresh nonce each time', async () => {
    const { client, seen } = broker((_p, b) => ({
      status: 200,
      json: { slot: b['slot'], phase: 'running', colour: 'a', drained: true },
    }));
    expect(await client.drain('3', 'demo3.example.test', 'promo-0001')).toBe('drained');
    expect(await client.drain('3', 'demo3.example.test', 'promo-0001')).toBe('drained');
    expect(seen.map((s) => s.path)).toEqual(['/demo-drain', '/demo-drain']);
    expect(seen[0]?.body).toEqual({
      slot: '3',
      hostname: 'demo3.example.test',
      promotionId: 'promo-0001',
    });
    expect(seen.every((s) => s.signatureOk)).toBe(true);
    expect(new Set(seen.map((s) => s.nonce)).size).toBe(2);
  });

  it('a slot outside 0 to 5 is never sent', async () => {
    const { client, seen } = broker(() => ({ status: 200 }));
    expect(await client.drain('demo-3', 'demo3.example.test', 'promo-0001')).toBe('refused');
    expect(await client.undrain('6', 'demo3.example.test', 'promo-0001')).toBe('refused');
    expect(seen).toEqual([]);
  });

  it('reads each answer of the drain route', async () => {
    const reply = (status: number, json: unknown) =>
      broker(() => ({ status, json })).client.drain('3', 'h.example.test', 'promo-0001');
    expect(await reply(503, { drained: false, error: 'late' })).toBe('unconfirmed');
    expect(await reply(409, { reason: 'locked' })).toBe('locked');
    expect(await reply(409, { reason: 'wrong-demo' })).toBe('mismatch');
    expect(await reply(409, { reason: 'drained-otherwise' })).toBe('refused');
    expect(await reply(409, { reason: 'drained-by-other' })).toBe('refused');
    expect(await reply(409, { reason: 'held-evidence' })).toBe('refused');
    expect(await reply(422, {})).toBe('refused');
    expect(await reply(401, {})).toBe('refused');
    // A 200 that is not a drained slot is not a success.
    expect(await reply(200, { slot: '3', drained: false })).toBe('refused');
    expect(await broker(() => 'down').client.drain('3', 'h.example.test', 'promo-0001')).toBe(
      'unanswered'
    );
  });

  it('reads each answer of the undrain route; a server error is cut short and sent again', async () => {
    const reply = (status: number, json: unknown) =>
      broker(() => ({ status, json })).client.undrain('3', 'h.example.test', 'promo-0001');
    expect(await reply(200, { slot: '3', phase: 'running', released: true })).toBe('released');
    expect(await reply(200, { slot: '3', phase: 'running', released: false })).toBe('not-held');
    expect(await reply(409, { reason: 'locked' })).toBe('locked');
    expect(await reply(409, { reason: 'wrong-demo' })).toBe('mismatch');
    expect(await reply(409, { reason: 'drained-by-other' })).toBe('refused');
    expect(await reply(502, {})).toBe('unconfirmed');
    expect(await broker(() => 'down').client.undrain('3', 'h.example.test', 'promo-0001')).toBe(
      'unanswered'
    );
  });

  it('refuses an address with a path, and one that is not http(s)', () => {
    for (const baseUrl of ['http://127.0.0.1:9/x', 'ftp://127.0.0.1', 'nonsense']) {
      expect(() => createBrokerDrainClient({ baseUrl, privateKeyRaw: KEY_BYTES })).toThrow(
        BrokerAddressError
      );
    }
  });
});
