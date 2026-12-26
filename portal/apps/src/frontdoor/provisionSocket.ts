import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { clampPanel, renderProvisioningPage, type ProspectContact } from './provisionPage.js';

/**
 * Pushes a prospect's own provisioning state to their open page over a
 * websocket, so the page moves on as each step passes without a reload.
 *
 * Structure only: the socket is bound to the address the identity service
 * verified at upgrade time, and it reads that address's state alone. The
 * page script is the progressive enhancement; the page's meta refresh (see
 * `fallbackRefreshTag`) keeps working when there is no script or the
 * connection drops.
 *
 * RFC 6455, server side, with no dependency: text frames out, masked client
 * frames in. Client data frames are ignored; close and ping are honoured.
 */

export const PROVISION_LIVE_PATH = '/provision/live';
/** The element the page script replaces; the route wraps the body in it. */
export const PUSH_TARGET_ID = 'provision-body';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_CLIENT_FRAME = 4096;
const OP_TEXT = 0x1;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;

export interface ProvisionStateView {
  readonly state: string;
  readonly address: string | null;
  readonly contact: ProspectContact;
}

/** Reads one visitor's own state. It is given only the verified address. */
export interface ProvisionStatePort {
  current(verifiedAddress: string): Promise<ProvisionStateView | undefined>;
}

export interface SocketLimits {
  /** Open connections one account may hold at once. */
  readonly perAccount: number;
  /** Open connections the process may hold at once. */
  readonly global: number;
  /** A connection closes once it is this old, whatever its state. */
  readonly maxAgeMs: number;
  /** How often the state is read for changes. */
  readonly pollMs: number;
}

export const DEFAULT_LIMITS: SocketLimits = {
  perAccount: 2,
  global: 200,
  maxAgeMs: 10 * 60 * 1000,
  pollMs: 1000,
};

export interface SocketDeps {
  readonly verifyAddress: (request: IncomingMessage) => Promise<string | undefined>;
  readonly state: ProvisionStatePort;
  readonly limits?: Partial<SocketLimits>;
  readonly onError?: (line: string) => void;
}

/** The meta refresh that keeps a page without script asking again. */
export function fallbackRefreshTag(seconds: number): string {
  if (!Number.isInteger(seconds) || seconds < 1) throw new RangeError('refresh seconds');
  return `<meta http-equiv="refresh" content="${seconds}">`;
}

/** The page script: replaces the body's target element with each pushed body. */
export const PUSH_CLIENT_SCRIPT =
  '(function () {' +
  "if (typeof WebSocket !== 'function') return;" +
  "var scheme = location.protocol === 'https:' ? 'wss://' : 'ws://';" +
  "var socket = new WebSocket(scheme + location.host + '" +
  PROVISION_LIVE_PATH +
  "' + location.search);" +
  'socket.onmessage = function (event) {' +
  'var message = JSON.parse(event.data);' +
  "var target = document.getElementById('" +
  PUSH_TARGET_ID +
  "');" +
  "if (target && typeof message.body === 'string') target.innerHTML = message.body;" +
  '};' +
  '})();';

export function acceptKey(key: string): string {
  return createHash('sha1')
    .update(key + WS_GUID)
    .digest('base64');
}

/** An unmasked server frame: one final frame of the given opcode. */
export function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const head: number[] = [0x80 | opcode];
  if (payload.length < 126) {
    head.push(payload.length);
  } else if (payload.length < 65536) {
    head.push(126, (payload.length >> 8) & 0xff, payload.length & 0xff);
  } else {
    const big = Buffer.alloc(8);
    big.writeBigUInt64BE(BigInt(payload.length));
    return Buffer.concat([Buffer.from([0x80 | opcode, 127]), big, payload]);
  }
  return Buffer.concat([Buffer.from(head), payload]);
}

export class ProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProtocolError';
  }
}

export interface ClientFrame {
  readonly opcode: number;
  readonly payload: Buffer;
}

/** Reads masked client frames from a stream of bytes; refuses unmasked or oversized ones. */
export class FrameReader {
  private pending = Buffer.alloc(0);

  push(chunk: Buffer): ClientFrame[] {
    this.pending = Buffer.concat([this.pending, chunk]);
    const frames: ClientFrame[] = [];
    for (;;) {
      const buf = this.pending;
      if (buf.length < 2) break;
      const first = buf[0]!;
      const second = buf[1]!;
      if ((second & 0x80) === 0) throw new ProtocolError('unmasked client frame');
      let length = second & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buf.length < 4) break;
        length = buf.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buf.length < 10) break;
        const big = buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_CLIENT_FRAME)) throw new ProtocolError('frame too large');
        length = Number(big);
        offset = 10;
      }
      if (length > MAX_CLIENT_FRAME) throw new ProtocolError('frame too large');
      if (buf.length < offset + 4 + length) break;
      const mask = buf.subarray(offset, offset + 4);
      const payload = Buffer.alloc(length);
      for (let i = 0; i < length; i++) {
        payload[i] = buf[offset + 4 + i]! ^ mask[i % 4]!;
      }
      frames.push({ opcode: first & 0x0f, payload });
      this.pending = buf.subarray(offset + 4 + length);
    }
    return frames;
  }
}

/** Counts open connections per account and overall; a release returns its slot once. */
export class ConnectionLimiter {
  private readonly perAccount = new Map<string, number>();
  private total = 0;

  constructor(private readonly limits: Pick<SocketLimits, 'perAccount' | 'global'>) {}

  acquire(account: string): (() => void) | undefined {
    const held = this.perAccount.get(account) ?? 0;
    if (this.total >= this.limits.global || held >= this.limits.perAccount) return undefined;
    this.perAccount.set(account, held + 1);
    this.total += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.total -= 1;
      const left = (this.perAccount.get(account) ?? 1) - 1;
      if (left <= 0) this.perAccount.delete(account);
      else this.perAccount.set(account, left);
    };
  }
}

function refuse(socket: Duplex, status: number, text: string): void {
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function validKey(key: string | undefined): key is string {
  if (key === undefined || key.length !== 24) return false;
  return Buffer.from(key, 'base64').length === 16;
}

/**
 * Handles an HTTP upgrade for the provisioning push. Returns a promise that
 * settles when the connection ends. The connection is opened only for a
 * verified address and only within the limits.
 */
export async function handleProvisionUpgrade(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  deps: SocketDeps
): Promise<void> {
  const limits: SocketLimits = { ...DEFAULT_LIMITS, ...deps.limits };
  const url = new URL(request.url ?? '/', 'http://front.door');
  if (url.pathname !== PROVISION_LIVE_PATH) return refuse(socket, 404, 'Not Found');
  const key = request.headers['sec-websocket-key'];
  if (request.headers['sec-websocket-version'] !== '13' || !validKey(key)) {
    return refuse(socket, 400, 'Bad Request');
  }
  const account = await deps.verifyAddress(request);
  if (account === undefined) return refuse(socket, 401, 'Unauthorized');
  if (socket.destroyed) return;
  const limiter = sharedLimiter(deps, limits);
  const release = limiter.acquire(account);
  if (release === undefined) return refuse(socket, 429, 'Too Many Requests');

  const panel = clampPanel(Number(url.searchParams.get('panel') ?? 0));
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`
  );
  await new Promise<void>((resolve) => {
    const reader = new FrameReader();
    let lastBody: string | undefined;
    let busy = false;
    let finished = false;
    const finish = (code: number): void => {
      if (finished) return;
      finished = true;
      clearInterval(poll);
      clearTimeout(ageTimer);
      release();
      if (!socket.destroyed) {
        const body = Buffer.alloc(2);
        body.writeUInt16BE(code);
        socket.end(encodeFrame(OP_CLOSE, body));
      }
      resolve();
    };
    const tick = async (): Promise<void> => {
      if (busy || finished) return;
      busy = true;
      try {
        const view = await deps.state.current(account);
        if (view === undefined) return finish(1000);
        const page = renderProvisioningPage(view.state, view.contact, view.address, panel);
        if (page === undefined) return finish(1000);
        if (page.body !== lastBody) {
          lastBody = page.body;
          socket.write(encodeFrame(OP_TEXT, Buffer.from(JSON.stringify({ body: page.body }))));
        }
        // A final state is pushed once and the connection then closes.
        if (page.refreshSeconds === null) finish(1000);
      } catch (error) {
        deps.onError?.(`frontdoor.provision.push ${error instanceof Error ? error.name : 'Error'}`);
        finish(1011);
      } finally {
        busy = false;
      }
    };
    const poll = setInterval(() => void tick(), limits.pollMs);
    const ageTimer = setTimeout(() => finish(1000), limits.maxAgeMs);
    socket.on('data', (chunk: Buffer) => {
      try {
        for (const frame of reader.push(chunk)) {
          if (frame.opcode === OP_CLOSE) return finish(1000);
          if (frame.opcode === OP_PING) socket.write(encodeFrame(OP_PONG, frame.payload));
        }
      } catch {
        finish(1002);
      }
    });
    socket.on('error', () => finish(1011));
    socket.on('close', () => finish(1000));
    if (head.length > 0) socket.emit('data', head);
    void tick();
  });
}

const limiters = new WeakMap<SocketDeps, ConnectionLimiter>();
function sharedLimiter(deps: SocketDeps, limits: SocketLimits): ConnectionLimiter {
  let limiter = limiters.get(deps);
  if (limiter === undefined) {
    limiter = new ConnectionLimiter(limits);
    limiters.set(deps, limiter);
  }
  return limiter;
}
