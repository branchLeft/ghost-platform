import { createServer, request as httpRequest, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough, type Duplex } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  acceptKey,
  createProvisionSockets,
  PROVISION_SOCKET_PATH,
  pushedStatus,
  textFrame,
  type ProvisionStatus,
} from '../src/frontdoor/provisionSocket.js';

const ORIGIN = 'https://front.example.test';
const KEY = 'dGhlIHNhbXBsZSBub25jZQ==';

interface Reply {
  readonly status: number;
  readonly socket?: Duplex;
  readonly head: Buffer;
}

/** Reads text frames from a server socket until the socket ends, returning their payloads. */
function readFrames(
  socket: Duplex,
  into: string[],
  ended: Promise<void>,
  head: Buffer
): Promise<void> {
  let buffer = head;
  const parse = (): void => {
    while (buffer.length >= 2) {
      const length = buffer[1]! & 0x7f;
      if (buffer.length < 2 + length) break;
      if ((buffer[0]! & 0x0f) === 0x1) into.push(buffer.subarray(2, 2 + length).toString('utf8'));
      buffer = buffer.subarray(2 + length);
    }
  };
  // A frame sent with the handshake arrives in the upgrade's head, not in the socket's data.
  parse();
  socket.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    parse();
  });
  return ended;
}

describe('the provisioning socket', () => {
  let server: Server;
  let port: number;
  let statuses: Map<string, ProvisionStatus[]>;
  let asked: string[];
  let closers: Array<() => void>;

  function script(address: string, sequence: ProvisionStatus[]): void {
    statuses.set(address, sequence);
  }

  beforeEach(async () => {
    statuses = new Map();
    asked = [];
    closers = [];
    const sockets = createProvisionSockets({
      publicOrigin: ORIGIN,
      session: (request) => {
        const who = request.headers['x-test-address'];
        return Promise.resolve(typeof who === 'string' ? { address: who } : undefined);
      },
      status: (address) => {
        asked.push(address);
        const queue = statuses.get(address);
        if (queue === undefined || queue.length === 0) return Promise.resolve(undefined);
        const next = queue.length > 1 ? queue.shift()! : queue[0]!;
        return Promise.resolve(next);
      },
      limits: { pollMs: 5, maxAgeMs: 60_000, perAccount: 1, total: 3 },
    });
    server = createServer();
    server.on('upgrade', (req, socket, head) => {
      void sockets.handleUpgrade(req, socket, head);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    for (const close of closers) close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  /** Opens a socket with the given headers and resolves with the handshake's answer. */
  function connect(headers: Record<string, string>, path = PROVISION_SOCKET_PATH): Promise<Reply> {
    return new Promise((resolve, reject) => {
      const req = httpRequest({
        host: '127.0.0.1',
        port,
        path,
        headers: {
          connection: 'Upgrade',
          upgrade: 'websocket',
          'sec-websocket-version': '13',
          'sec-websocket-key': KEY,
          origin: ORIGIN,
          ...headers,
        },
      });
      req.on('response', (res) => {
        res.resume();
        resolve({ status: res.statusCode ?? 0, head: Buffer.alloc(0) });
      });
      req.on('upgrade', (_res, socket, head) => {
        closers.push(() => socket.destroy());
        // Consume the socket so its end is seen, as a browser would.
        socket.resume();
        resolve({ status: 101, socket, head });
      });
      req.on('error', reject);
      req.end();
    });
  }

  it('answers the RFC 6455 example key with its example accept value', () => {
    expect(acceptKey(KEY)).toBe('s3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
  });

  it('pushes the first state at once, then each change and never a repeat', async () => {
    script('a@example.test', [
      { state: 'CLAIMED', address: null },
      { state: 'CLAIMED', address: null },
      { state: 'PROVISIONING', address: null },
      { state: 'LIVE', address: 'site.example.test' },
    ]);
    const reply = await connect({ 'x-test-address': 'a@example.test' });
    expect(reply.status).toBe(101);
    const got: string[] = [];
    await readFrames(reply.socket!, got, waitFor(reply.socket!, 300), reply.head);
    expect(got).toEqual([
      '{"state":"CLAIMED"}',
      '{"state":"PROVISIONING"}',
      '{"state":"LIVE","address":"site.example.test"}',
    ]);
  });

  it('never shows LIVE without an address: the state stays on its last step', () => {
    expect(pushedStatus({ state: 'LIVE', address: null })).toEqual({ state: 'PROVISIONING' });
    expect(pushedStatus({ state: 'LIVE', address: 'x.example.test' })).toEqual({
      state: 'LIVE',
      address: 'x.example.test',
    });
    expect(pushedStatus({ state: 'SOMETHING_ELSE', address: null })).toBeUndefined();
  });

  it('a second session hears only its own request, never the first one’s', async () => {
    script('a@example.test', [{ state: 'FAILED', address: null }]);
    script('b@example.test', [{ state: 'CLAIMED', address: null }]);
    const b = await connect({ 'x-test-address': 'b@example.test' });
    const got: string[] = [];
    await readFrames(b.socket!, got, waitFor(b.socket!, 300), b.head);
    expect(got).toEqual(['{"state":"CLAIMED"}']);
    expect(asked.every((address) => address === 'b@example.test')).toBe(true);
  });

  it('refuses a signed-out visitor, a wrong origin and another path', async () => {
    expect((await connect({})).status).toBe(401);
    expect(
      (await connect({ 'x-test-address': 'a@example.test', origin: 'https://evil.example' })).status
    ).toBe(403);
    expect((await connect({ 'x-test-address': 'a@example.test' }, '/provision')).status).toBe(404);
  });

  it('holds the per-account limit and the total', async () => {
    script('a@example.test', [{ state: 'CLAIMED', address: null }]);
    script('b@example.test', [{ state: 'CLAIMED', address: null }]);
    const first = await connect({ 'x-test-address': 'a@example.test' });
    expect(first.status).toBe(101);
    expect((await connect({ 'x-test-address': 'a@example.test' })).status).toBe(503);
    expect((await connect({ 'x-test-address': 'b@example.test' })).status).toBe(101);
  });

  it('closes a socket at its set age', async () => {
    const sockets = createProvisionSockets({
      publicOrigin: ORIGIN,
      session: () => Promise.resolve({ address: 'a@example.test' }),
      status: () => Promise.resolve(undefined),
      limits: { maxAgeMs: 30, pollMs: 5 },
    });
    const aged = createServer();
    aged.on('upgrade', (req, socket, head) => {
      void sockets.handleUpgrade(req, socket, head);
    });
    await new Promise<void>((resolve) => aged.listen(0, '127.0.0.1', resolve));
    const agedPort = (aged.address() as AddressInfo).port;
    const reply = await new Promise<Reply>((resolve, reject) => {
      const req = httpRequest({
        host: '127.0.0.1',
        port: agedPort,
        path: PROVISION_SOCKET_PATH,
        headers: {
          connection: 'Upgrade',
          upgrade: 'websocket',
          'sec-websocket-version': '13',
          'sec-websocket-key': KEY,
          origin: ORIGIN,
        },
      });
      req.on('upgrade', (_r, socket, head) => {
        socket.resume();
        resolve({ status: 101, socket, head });
      });
      req.on('error', reject);
      req.end();
    });
    await new Promise<void>((resolve) => reply.socket!.on('close', () => resolve()));
    expect(sockets.open()).toBe(0);
    await new Promise<void>((resolve) => aged.close(() => resolve()));
  });

  it('survives a reset during the session lookup without an unhandled error', async () => {
    let releaseLookup: (value: undefined) => void = () => undefined;
    const sockets = createProvisionSockets({
      publicOrigin: ORIGIN,
      session: () => new Promise((resolve) => (releaseLookup = resolve)),
      status: () => Promise.resolve(undefined),
    });
    const fake = new PassThrough();
    const request = {
      method: 'GET',
      url: PROVISION_SOCKET_PATH,
      headers: {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': KEY,
        origin: ORIGIN,
      },
    } as unknown as IncomingMessage;
    const handled = sockets.handleUpgrade(request, fake, Buffer.alloc(0));
    // A connection reset while the session is looked up: with no listener this throws and the process dies.
    expect(() =>
      fake.emit('error', Object.assign(new Error('reset'), { code: 'ECONNRESET' }))
    ).not.toThrow();
    releaseLookup(undefined);
    await handled;
    expect(sockets.open()).toBe(0);
    expect(fake.destroyed).toBe(true);
  });

  it('frees the slot when the visitor half-closes, without waiting for the age limit', async () => {
    const sockets = createProvisionSockets({
      publicOrigin: ORIGIN,
      session: () => Promise.resolve({ address: 'a@example.test' }),
      status: () => Promise.resolve(undefined),
      limits: { maxAgeMs: 60_000, pollMs: 5 },
    });
    const halfClosing = createServer();
    halfClosing.on('upgrade', (req, socket, head) => {
      void sockets.handleUpgrade(req, socket, head);
    });
    await new Promise<void>((resolve) => halfClosing.listen(0, '127.0.0.1', resolve));
    const halfPort = (halfClosing.address() as AddressInfo).port;
    const socket = await new Promise<Duplex>((resolve, reject) => {
      const req = httpRequest({
        host: '127.0.0.1',
        port: halfPort,
        path: PROVISION_SOCKET_PATH,
        headers: {
          connection: 'Upgrade',
          upgrade: 'websocket',
          'sec-websocket-version': '13',
          'sec-websocket-key': KEY,
          origin: ORIGIN,
        },
      });
      req.on('upgrade', (_r, up) => {
        up.resume();
        resolve(up);
      });
      req.on('error', reject);
      req.end();
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sockets.open()).toBe(1);
    // The visitor's FIN with no close frame: the slot must free now, not at the 60-second age limit.
    (socket as unknown as { end: () => void }).end();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(sockets.open()).toBe(0);
    await new Promise<void>((resolve) => halfClosing.close(() => resolve()));
  });

  it('frames a payload longer than 125 bytes with the 16-bit length', () => {
    const text = 'x'.repeat(200);
    const frame = textFrame(text);
    expect(frame[0]).toBe(0x81);
    expect(frame[1]).toBe(126);
    expect(frame.readUInt16BE(2)).toBe(200);
    expect(frame.subarray(4).toString('utf8')).toBe(text);
  });
});

/** Resolves when the socket ends, or after `ms` when it stays open. */
function waitFor(socket: Duplex, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    socket.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}
