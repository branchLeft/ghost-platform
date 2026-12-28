import { afterEach, describe, expect, it } from 'vitest';
import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { signRequest } from '../../src/signing.js';
import {
  TunnelAddressError,
  createTunnelBroker,
  type DemoBroker,
} from '../../src/controlPlaneDemoBroker.js';
import { descriptorForSlot } from '../helpers/fixtures.js';
import { controllableHealth, SLOT, tunnelTo } from '../helpers/demoProvisionRig.js';
import { generateTestKeyPair } from '../helpers/signer.js';
import { startTestBroker, type TestBroker } from '../helpers/testBroker.js';

let broker: TestBroker | undefined;
afterEach(async () => {
  await broker?.close();
  broker = undefined;
});

async function started(): Promise<{ broker: TestBroker; tunnel: DemoBroker }> {
  const health = controllableHealth();
  broker = await startTestBroker({ wrapDeps: (deps) => ({ ...deps, healthChecker: health }) });
  return { broker, tunnel: tunnelTo(broker) };
}

describe('createTunnelBroker', () => {
  it('signs a reconcile the broker verifies, and reads its colour', async () => {
    const { tunnel } = await started();
    expect(await tunnel.reconcile(SLOT, descriptorForSlot(SLOT))).toEqual({
      kind: 'running',
      slot: SLOT,
      colour: 'a',
    });
  });

  it('reads status as the phase and the colour health, and nothing else', async () => {
    const { tunnel } = await started();
    expect(await tunnel.status(SLOT)).toEqual({ phase: 'free', healthy: false });
    await tunnel.reconcile(SLOT, descriptorForSlot(SLOT));
    expect(await tunnel.status(SLOT)).toEqual({ phase: 'running', healthy: true });
  });

  it('resets a slot to free, and says so', async () => {
    const { tunnel } = await started();
    await tunnel.reconcile(SLOT, descriptorForSlot(SLOT));
    expect(await tunnel.reset(SLOT)).toBe('free');
    expect(await tunnel.status(SLOT)).toMatchObject({ phase: 'free' });
  });

  it('freezes a running slot and says the evidence is detached', async () => {
    const { tunnel } = await started();
    await tunnel.reconcile(SLOT, descriptorForSlot(SLOT));
    const answer = await tunnel.freeze(SLOT);
    expect(answer.reply).toBe('detached');
    // The receipt names this slot's entry and a digest, and nothing else.
    expect(answer).toMatchObject({
      receipt: { entry: expect.stringMatching(new RegExp(`^${SLOT}-\\d+$`)) },
    });
    // The slot is held, not reset: the reset is a separate, later call.
    expect(await tunnel.status(SLOT)).toMatchObject({ phase: 'error' });
    expect(await tunnel.reset(SLOT)).toBe('free');
  });

  it('says a slot that is free has nothing to freeze', async () => {
    const { tunnel } = await started();
    expect((await tunnel.freeze(SLOT)).reply).toBe('nothing-to-freeze');
  });

  it('a request signed with a key the broker does not know is refused, with no body read into the reply', async () => {
    const { broker: b } = await started();
    const stranger = createTunnelBroker({
      baseUrl: b.baseUrl,
      privateKeyRaw: generateTestKeyPair().privateKeyRaw,
      nowSeconds: () => Math.floor(b.nowMs() / 1000),
    });
    expect(await stranger.reconcile(SLOT, descriptorForSlot(SLOT))).toEqual({
      kind: 'refused',
      status: 401,
    });
    expect(await stranger.reset(SLOT)).toBe('refused');
    expect((await stranger.freeze(SLOT)).reply).toBe('refused');
  });

  it('a stale timestamp is refused by the replay window', async () => {
    const { broker: b } = await started();
    const stale = createTunnelBroker({
      baseUrl: b.baseUrl,
      privateKeyRaw: b.keyPair.privateKeyRaw,
      nowSeconds: () => Math.floor(b.nowMs() / 1000) - 3600,
    });
    expect(await stale.reconcile(SLOT, descriptorForSlot(SLOT))).toMatchObject({ kind: 'refused' });
  });

  it('answers unanswered, never throws, when nothing is listening or the call times out', async () => {
    const down = createTunnelBroker({
      baseUrl: 'http://127.0.0.1:1',
      privateKeyRaw: generateTestKeyPair().privateKeyRaw,
      timeoutMs: 500,
    });
    expect(await down.reconcile(SLOT, descriptorForSlot(SLOT))).toEqual({ kind: 'unanswered' });
    expect(await down.reset(SLOT)).toBe('unanswered');
    expect(await down.status(SLOT)).toBeUndefined();
  });

  it('does not take a 200 that is not the documented answer for a success', async () => {
    const odd = createTunnelBroker({
      baseUrl: 'http://127.0.0.1:8090',
      privateKeyRaw: generateTestKeyPair().privateKeyRaw,
      fetch: async () =>
        new Response(JSON.stringify({ slot: '1', phase: 'running' }), { status: 200 }),
    });
    expect(await odd.reconcile(SLOT, descriptorForSlot(SLOT))).toEqual({
      kind: 'refused',
      status: 200,
    });
  });

  it('reads a malformed or refused status as no answer', async () => {
    for (const answer of [
      new Response('not json', { status: 200 }),
      new Response(JSON.stringify({ phase: 'running' }), { status: 200 }),
      new Response('{}', { status: 404 }),
    ]) {
      const tunnel = createTunnelBroker({
        baseUrl: 'http://127.0.0.1:8090',
        privateKeyRaw: generateTestKeyPair().privateKeyRaw,
        fetch: async () => answer.clone(),
      });
      expect(await tunnel.status(SLOT)).toBeUndefined();
    }
  });

  it('never sends a signing key to an address a public resolver could answer', () => {
    const key = generateTestKeyPair().privateKeyRaw;
    for (const baseUrl of [
      'https://broker.example.com',
      'http://8.8.8.8:8090',
      'ftp://127.0.0.1',
      'not a url',
      'http://172.32.0.1',
    ]) {
      expect(() => createTunnelBroker({ baseUrl, privateKeyRaw: key })).toThrow(TunnelAddressError);
    }
    for (const baseUrl of [
      'http://127.0.0.1:8090',
      'http://localhost:8090/',
      'http://[::1]:8090',
      'http://10.20.1.5:8090',
      'http://172.17.0.1:8090',
      'http://192.168.1.2:8090',
    ]) {
      expect(() => createTunnelBroker({ baseUrl, privateKeyRaw: key })).not.toThrow();
    }
  });

  it('reads a 409 with reason locked as retry-later, and any other 409 as a refusal', async () => {
    const answering = (status: number, body: unknown): DemoBroker =>
      createTunnelBroker({
        baseUrl: 'http://127.0.0.1:8090',
        privateKeyRaw: generateTestKeyPair().privateKeyRaw,
        fetch: async () => new Response(JSON.stringify(body), { status }),
      });
    const locked = { error: 'locked by a concurrent request', reason: 'locked' };
    const held = { error: 'held evidence', reason: 'held-evidence' };
    const occupied = { error: 'occupied' };

    expect(await answering(409, locked).reconcile(SLOT, descriptorForSlot(SLOT))).toEqual({
      kind: 'locked',
    });
    expect(await answering(409, occupied).reconcile(SLOT, descriptorForSlot(SLOT))).toEqual({
      kind: 'refused',
      status: 409,
    });
    // The reason is read only on a 409: it is not a way to talk a 500 into a retry.
    expect(await answering(500, locked).reconcile(SLOT, descriptorForSlot(SLOT))).toEqual({
      kind: 'refused',
      status: 500,
    });
    expect(await answering(409, locked).reset(SLOT)).toBe('locked');
    expect(await answering(409, held).reset(SLOT)).toBe('refused');
    expect(await answering(409, occupied).reset(SLOT)).toBe('refused');
    expect(await answering(500, locked).reset(SLOT)).toBe('refused');
  });

  it("meets the real broker's held slot lock as locked, not as a refusal", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const health = controllableHealth();
    broker = await startTestBroker({
      wrapDeps: (deps) => ({
        ...deps,
        healthChecker: health,
        renderer: {
          render: async (descriptor) => {
            await held;
            return deps.renderer.render(descriptor);
          },
        },
      }),
    });
    const tunnel = tunnelTo(broker);
    const first = tunnel.reconcile(SLOT, descriptorForSlot(SLOT));
    await new Promise((r) => setTimeout(r, 50));
    expect(await tunnel.reconcile(SLOT, descriptorForSlot(SLOT))).toEqual({ kind: 'locked' });
    expect(await tunnel.reset(SLOT)).toBe('locked');
    release();
    expect(await first).toEqual({ kind: 'running', slot: SLOT, colour: 'a' });
  });
});

/** Every file under a directory, by its path and its text. A missing directory is empty. */
async function filesUnder(dir: string): Promise<Record<string, string>> {
  const names = await readdir(dir, { recursive: true }).catch(() => [] as string[]);
  const out: Record<string, string> = {};
  for (const name of names) {
    const path = join(dir, name);
    if ((await stat(path)).isFile()) out[name] = await readFile(path, 'utf8');
  }
  return out;
}

/** Everything a key check could change on the broker: state, leases, drain flags, the slot file, the wrapper's log and the side effects. */
async function brokerSnapshot(b: TestBroker): Promise<unknown> {
  return {
    state: await filesUnder(b.stateDir),
    lease: await filesUnder(b.leaseDir),
    drainFlags: await filesUnder(b.drainFlagDir),
    slots: await readFile(b.slotsPath, 'utf8').catch(() => null),
    wrapper: await readFile(b.wrapperLogPath, 'utf8').catch(() => null),
    renders: b.renderer.calls.length,
    adminCalls: b.adminApi.calls.length,
    imageLoads: b.imageLoader.calls.length,
  };
}

describe('checkKey', () => {
  it('posts the body {} to /reconcile, signed over exactly those bytes', async () => {
    const key = generateTestKeyPair();
    const sent: { url: string; init: RequestInit }[] = [];
    const tunnel = createTunnelBroker({
      baseUrl: 'http://127.0.0.1:8090',
      privateKeyRaw: key.privateKeyRaw,
      nowSeconds: () => 1_700_000_000,
      nonce: () => 'nonce-1',
      fetch: async (url, init) => {
        sent.push({ url: String(url), init: init ?? {} });
        return new Response('{}', { status: 422 });
      },
    });
    await tunnel.checkKey();
    expect(sent).toHaveLength(1);
    const [call] = sent;
    expect(call?.url).toBe('http://127.0.0.1:8090/reconcile');
    expect(call?.init.method).toBe('POST');
    expect((call?.init.body as Buffer).toString('utf8')).toBe('{}');
    const headers = call?.init.headers as Record<string, string>;
    expect(headers['X-Broker-Timestamp']).toBe('1700000000');
    expect(headers['X-Broker-Nonce']).toBe('nonce-1');
    // Ed25519 signing is deterministic: the signature over these exact bytes is this one.
    expect(headers['X-Broker-Signature']).toBe(
      signRequest(
        key.privateKeyRaw,
        'POST',
        '/reconcile',
        '1700000000',
        'nonce-1',
        Buffer.from('{}')
      )
    );
  });

  it.each([
    [422, { kind: 'accepted' }],
    [401, { kind: 'refused' }],
    [200, { kind: 'other', status: 200 }],
    [404, { kind: 'other', status: 404 }],
  ])('answers %i as %j', async (status, expected) => {
    const tunnel = createTunnelBroker({
      baseUrl: 'http://127.0.0.1:8090',
      privateKeyRaw: generateTestKeyPair().privateKeyRaw,
      fetch: async () => new Response('{}', { status }),
    });
    expect(await tunnel.checkKey()).toEqual(expected);
  });

  it('a throw from fetch is unanswered, and never a throw out of checkKey', async () => {
    const tunnel = createTunnelBroker({
      baseUrl: 'http://127.0.0.1:8090',
      privateKeyRaw: generateTestKeyPair().privateKeyRaw,
      fetch: async () => {
        throw new Error('connect ECONNREFUSED');
      },
    });
    expect(await tunnel.checkKey()).toEqual({ kind: 'unanswered' });
  });

  it('a call that outlives its deadline is unanswered', async () => {
    const tunnel = createTunnelBroker({
      baseUrl: 'http://127.0.0.1:8090',
      privateKeyRaw: generateTestKeyPair().privateKeyRaw,
      timeoutMs: 50,
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    });
    expect(await tunnel.checkKey()).toEqual({ kind: 'unanswered' });
  });
});

describe('checkKey against the real broker', () => {
  it('the right key is accepted, and nothing in the broker changes', async () => {
    const { broker: b, tunnel } = await started();
    const before = await brokerSnapshot(b);
    expect(await tunnel.checkKey()).toEqual({ kind: 'accepted' });
    expect(await brokerSnapshot(b)).toEqual(before);
    expect(b.logs).toEqual([]);
    expect(await tunnel.status(SLOT)).toEqual({ phase: 'free', healthy: false });
  });

  it('another key is refused, and nothing in the broker changes', async () => {
    const { broker: b } = await started();
    const stranger = createTunnelBroker({
      baseUrl: b.baseUrl,
      privateKeyRaw: generateTestKeyPair().privateKeyRaw,
      nowSeconds: () => Math.floor(b.nowMs() / 1000),
    });
    const before = await brokerSnapshot(b);
    expect(await stranger.checkKey()).toEqual({ kind: 'refused' });
    expect(await brokerSnapshot(b)).toEqual(before);
    expect(b.logs).toEqual([expect.stringMatching(/^refused POST \/reconcile: /)]);
  });
});
