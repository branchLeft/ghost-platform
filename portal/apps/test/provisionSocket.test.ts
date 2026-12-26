import { createServer, type Server } from 'node:http';
import { connect, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ConnectionLimiter,
  FrameReader,
  PROVISION_LIVE_PATH,
  ProtocolError,
  encodeFrame,
  fallbackRefreshTag,
  handleProvisionUpgrade,
  type ProvisionStateView,
  type SocketDeps,
} from '../src/frontdoor/provisionSocket.js';

const CONTACT = { address: 'hello@example.test', bookingUrl: 'https://book.example.test/call' };
const KEY = 'dGhlIHNhbXBsZSBub25jZQ==';

/** A state the test can move: keyed by the verified address the socket is given. */
class FakeStates {
  readonly views = new Map<string, ProvisionStateView>();
  async current(account: string): Promise<ProvisionStateView | undefined> {
    return this.views.get(account);
  }
}

interface Reply {
  readonly status: number;
  readonly frames: { opcode: number; text: string }[];
  readonly socket: Socket;
}

/** Reads server frames (unmasked) from the socket's bytes. */
function parseServerFrames(buffer: Buffer): {
  frames: { opcode: number; text: string }[];
  rest: Buffer;
} {
  const frames: { opcode: number; text: string }[] = [];
  let at = 0;
  for (;;) {
    if (buffer.length - at < 2) break;
    const opcode = buffer[at]! & 0x0f;
    let length = buffer[at + 1]! & 0x7f;
    let offset = at + 2;
    if (length === 126) {
      if (buffer.length - at < 4) break;
      length = buffer.readUInt16BE(at + 2);
      offset = at + 4;
    }
    if (buffer.length < offset + length) break;
    frames.push({ opcode, text: buffer.subarray(offset, offset + length).toString('utf8') });
    at = offset + length;
  }
  return { frames, rest: buffer.subarray(at) };
}

function openSocket(
  port: number,
  account: string | undefined,
  path = `${PROVISION_LIVE_PATH}?panel=0`
): Promise<Handle> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    let raw: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let headerDone = false;
    const frames: { opcode: number; text: string }[] = [];
    const waiters: { predicate: (r: Reply) => boolean; done: (r: Reply) => void }[] = [];
    const current = (): Reply => ({ status: handle.status, frames: [...frames], socket });
    const notify = (): void => {
      for (const waiter of [...waiters]) {
        if (waiter.predicate(current())) {
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.done(current());
        }
      }
    };
    const handle: Handle = {
      status: 0,
      frames,
      socket,
      waitFor(predicate, ms = 3000) {
        return new Promise<Reply>((done, fail) => {
          const timer = setTimeout(() => fail(new Error('timed out waiting for frames')), ms);
          waiters.push({
            predicate,
            done: (r) => {
              clearTimeout(timer);
              done(r);
            },
          });
          notify();
        });
      },
    };
    socket.on('connect', () => {
      socket.write(
        `GET ${path} HTTP/1.1\r\nHost: front.test\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${KEY}\r\n` +
          (account === undefined ? '' : `x-test-account: ${account}\r\n`) +
          '\r\n'
      );
    });
    socket.on('data', (chunk: Buffer) => {
      raw = Buffer.concat([raw, chunk]);
      if (!headerDone) {
        const end = raw.indexOf('\r\n\r\n');
        if (end === -1) return;
        handle.status = Number(raw.subarray(9, 12).toString('ascii'));
        raw = raw.subarray(end + 4);
        headerDone = true;
        resolve(handle);
      }
      const parsed = parseServerFrames(raw);
      raw = parsed.rest;
      frames.push(...parsed.frames);
      notify();
    });
    socket.on('error', reject);
  });
}

interface Handle {
  status: number;
  readonly frames: { opcode: number; text: string }[];
  readonly socket: Socket;
  waitFor(predicate: (r: Reply) => boolean, ms?: number): Promise<Reply>;
}

const upgraded = new Set<Duplex>();
let server: Server;
let port: number;
let states: FakeStates;

function start(overrides: Partial<SocketDeps['limits']> = {}): void {
  const deps: SocketDeps = {
    verifyAddress: async (request) => {
      const header = request.headers['x-test-account'];
      return typeof header === 'string' ? header : undefined;
    },
    state: states,
    limits: { pollMs: 10, maxAgeMs: 60_000, perAccount: 2, global: 10, ...overrides },
  };
  server = createServer((_req, res) => res.end());
  server.on('upgrade', (request, socket, head) => {
    upgraded.add(socket);
    void handleProvisionUpgrade(request, socket, head, deps);
  });
  server.listen(0, '127.0.0.1');
}

beforeEach(() => {
  states = new FakeStates();
});

afterEach(async () => {
  // Upgraded sockets are no longer tracked by the HTTP server: end them here.
  for (const socket of upgraded) socket.destroy();
  upgraded.clear();
  await new Promise<void>((resolve) => {
    if (!server) return resolve();
    server.close(() => resolve());
    server.closeAllConnections();
  });
});

async function listening(): Promise<number> {
  while (!server.listening) await new Promise((r) => setTimeout(r, 2));
  return (server.address() as AddressInfo).port;
}

describe('provision push: the visitor sees their own state move', () => {
  it('pushes each change, and the ready page only once an address is known', async () => {
    start();
    port = await listening();
    states.views.set('a@example.test', { state: 'PROVISIONING', address: null, contact: CONTACT });
    const reply = await openSocket(port, 'a@example.test');
    expect(reply.status).toBe(101);
    await reply.waitFor((r) => r.frames.length >= 1);
    expect(reply.frames[0]!.text).toContain('PROVISIONING_BODY');
    states.views.set('a@example.test', { state: 'LIVE', address: null, contact: CONTACT });
    await reply.waitFor((r) => r.frames.some((f) => f.text.includes('STEP_CHECKING_LABEL')));
    expect(reply.frames.some((f) => f.text.includes('DEMO_READY_HEADING'))).toBe(false);
    states.views.set('a@example.test', {
      state: 'LIVE',
      address: 'k7m.demo.example.test',
      contact: CONTACT,
    });
    const last = await reply.waitFor((r) =>
      r.frames.some((f) => f.text.includes('DEMO_READY_HEADING'))
    );
    expect(last.frames.at(-1)!.opcode).toBe(0x8);
    reply.socket.destroy();
  });

  it("a second session cannot listen to the first one's state", async () => {
    start();
    port = await listening();
    states.views.set('a@example.test', {
      state: 'LIVE',
      address: 'a.demo.example.test',
      contact: CONTACT,
    });
    states.views.set('b@example.test', { state: 'CLAIMED', address: null, contact: CONTACT });
    const b = await openSocket(port, 'b@example.test');
    await b.waitFor((r) => r.frames.length >= 1);
    const all = b.frames.map((f) => f.text).join('');
    expect(all).not.toContain('a.demo.example.test');
    expect(all).toContain('PROVISIONING_BODY');
    b.socket.destroy();
  });

  it('refuses an unverified request and a request with no state', async () => {
    start();
    port = await listening();
    expect((await openSocket(port, undefined)).status).toBe(401);
    const none = await openSocket(port, 'nobody@example.test');
    await none.waitFor((r) => r.frames.some((f) => f.opcode === 0x8));
    none.socket.destroy();
  });

  it('closes a connection once it is older than the set age', async () => {
    start({ maxAgeMs: 50 });
    port = await listening();
    states.views.set('a@example.test', { state: 'CLAIMED', address: null, contact: CONTACT });
    const reply = await openSocket(port, 'a@example.test');
    await reply.waitFor((r) => r.frames.some((f) => f.opcode === 0x8));
    reply.socket.destroy();
  });

  it('answers a ping with a pong', async () => {
    start();
    port = await listening();
    states.views.set('a@example.test', { state: 'CLAIMED', address: null, contact: CONTACT });
    const reply = await openSocket(port, 'a@example.test');
    await reply.waitFor((r) => r.frames.length >= 1);
    const mask = Buffer.from([1, 2, 3, 4]);
    const ping = Buffer.from([0x89, 0x80 | 2, ...mask, 0 ^ 1, 0 ^ 2]);
    reply.socket.write(ping);
    await reply.waitFor((r) => r.frames.some((f) => f.opcode === 0xa));
    reply.socket.destroy();
  });

  it('holds per-account and global connection limits', async () => {
    start({ perAccount: 1, global: 2 });
    port = await listening();
    for (const account of ['a@example.test', 'b@example.test', 'c@example.test']) {
      states.views.set(account, { state: 'CLAIMED', address: null, contact: CONTACT });
    }
    const first = await openSocket(port, 'a@example.test');
    expect(first.status).toBe(101);
    expect((await openSocket(port, 'a@example.test')).status).toBe(429);
    const second = await openSocket(port, 'b@example.test');
    expect(second.status).toBe(101);
    expect((await openSocket(port, 'c@example.test')).status).toBe(429);
    for (const r of [first, second]) r.socket.destroy();
  });
});

describe('provision push: framing and fallback', () => {
  it('encodes server frames of every length class', () => {
    expect(encodeFrame(0x1, Buffer.alloc(5))[1]).toBe(5);
    expect(encodeFrame(0x1, Buffer.alloc(300))[1]).toBe(126);
    expect(encodeFrame(0x1, Buffer.alloc(70000))[1]).toBe(127);
  });

  it('reads a masked client frame and refuses an unmasked one', () => {
    const mask = Buffer.from([9, 8, 7, 6]);
    const text = Buffer.from('hi');
    const masked = Buffer.concat([
      Buffer.from([0x81, 0x80 | 2]),
      mask,
      Buffer.from([text[0]! ^ 9, text[1]! ^ 8]),
    ]);
    const frames = new FrameReader().push(masked);
    expect(frames[0]!.payload.toString()).toBe('hi');
    expect(() => new FrameReader().push(Buffer.from([0x81, 0x02, 0x68, 0x69]))).toThrow(
      ProtocolError
    );
  });

  it('keeps a page without script asking again', () => {
    expect(fallbackRefreshTag(5)).toBe('<meta http-equiv="refresh" content="5">');
    expect(() => fallbackRefreshTag(0)).toThrow(RangeError);
  });

  it('the limiter returns a slot once and only once', () => {
    const limiter = new ConnectionLimiter({ perAccount: 1, global: 1 });
    const release = limiter.acquire('a');
    expect(release).toBeDefined();
    expect(limiter.acquire('a')).toBeUndefined();
    release!();
    release!();
    expect(limiter.acquire('a')).toBeDefined();
  });
});
