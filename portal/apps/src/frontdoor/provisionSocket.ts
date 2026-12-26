import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

/**
 * The websocket on which a visitor's open provisioning page hears each change of their own request.
 * It is served on its own path, carries the state and nothing else, and listens only for the session
 * that made the request. A page with no script, or a dropped connection, keeps its own reload.
 *
 * Written on node:crypto and node:stream, with no package: the server only ever writes text frames
 * and answers the client's close and ping. Nothing here renders markup.
 */

/** The path the socket is served on. */
export const PROVISION_SOCKET_PATH = '/provision/events';

const HANDSHAKE_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const CLOSE_FRAME = Buffer.from([0x88, 0x00]);
const PONG_FRAME = Buffer.from([0x8a, 0x00]);
const OPCODE_CLOSE = 0x8;
const OPCODE_PING = 0x9;

/** The demo state as the provisioning data reports it, with its address once known. */
export interface ProvisionStatus {
  readonly state: string;
  /** The demo's own hostname; null until the site has an address. */
  readonly address: string | null;
}

/** What a socket pushes: the state, and the address only on LIVE. */
export interface PushedStatus {
  readonly state: string;
  readonly address?: string;
}

export interface ProvisionSocketLimits {
  /** Open sockets for one account at a time. */
  readonly perAccount: number;
  /** Open sockets in all. */
  readonly total: number;
  /** A socket closes at this age, whatever its state. */
  readonly maxAgeMs: number;
  /** How often the server asks the data layer for each open socket's status. */
  readonly pollMs: number;
}

export const DEFAULT_LIMITS: ProvisionSocketLimits = {
  perAccount: 2,
  total: 500,
  maxAgeMs: 10 * 60 * 1000,
  pollMs: 2000,
};

export interface ProvisionSocketOptions {
  readonly publicOrigin: string;
  /** The signed-in address; undefined is signed out. A throw is a 503. */
  readonly session: (request: IncomingMessage) => Promise<{ readonly address: string } | undefined>;
  /** The request's status for one verified address; undefined when it has none. */
  readonly status: (verifiedAddress: string) => Promise<ProvisionStatus | undefined>;
  readonly limits?: Partial<ProvisionSocketLimits>;
  /** Receives one line per error that is answered rather than thrown: the step and the error's name only. */
  readonly onError?: (line: string) => void;
}

export interface ProvisionSockets {
  /** Answers one upgrade request on the socket's own path, or refuses it. */
  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void>;
  /** The number of sockets open now. */
  open(): number;
}

/** The Sec-WebSocket-Accept value for a client's key (RFC 6455, section 4.2.2). */
export function acceptKey(key: string): string {
  return createHash('sha1')
    .update(key + HANDSHAKE_GUID)
    .digest('base64');
}

/** One unmasked server text frame carrying `text`, with the RFC 6455 length forms. */
export function textFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.from([0x81, length]);
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

/**
 * The state a socket may push. A demo that is LIVE with no address is not LIVE to the visitor: it stays on
 * the last step until its address is known. The data is never shown as ready without one.
 */
export function pushedStatus(status: ProvisionStatus): PushedStatus | undefined {
  if (status.state === 'LIVE') {
    return status.address === null
      ? { state: 'PROVISIONING' }
      : { state: 'LIVE', address: status.address };
  }
  if (status.state === 'CLAIMED' || status.state === 'PROVISIONING' || status.state === 'FAILED') {
    return { state: status.state };
  }
  return undefined;
}

interface Live {
  readonly address: string;
  readonly socket: Duplex;
  sent: string | undefined;
  busy: boolean;
}

export function createProvisionSockets(options: ProvisionSocketOptions): ProvisionSockets {
  const limits: ProvisionSocketLimits = { ...DEFAULT_LIMITS, ...options.limits };
  const allowedOrigin = new URL(options.publicOrigin).origin;
  const live = new Set<Live>();
  const perAccount = new Map<string, number>();
  const report = (step: string, error: unknown): void =>
    options.onError?.(`frontdoor.${step} ${error instanceof Error ? error.name : 'Error'}`);

  const refuse = (socket: Duplex, status: number, reason: string): void => {
    socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  };

  const register = (address: string, socket: Duplex, head: Buffer): void => {
    const entry: Live = { address, socket, sent: undefined, busy: false };
    live.add(entry);
    perAccount.set(address, (perAccount.get(address) ?? 0) + 1);

    let poll: NodeJS.Timeout | undefined;
    let age: NodeJS.Timeout | undefined;
    let finished = false;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      if (poll !== undefined) clearInterval(poll);
      if (age !== undefined) clearTimeout(age);
      live.delete(entry);
      const count = (perAccount.get(address) ?? 1) - 1;
      if (count > 0) perAccount.set(address, count);
      else perAccount.delete(address);
    };
    const close = (): void => {
      if (!socket.destroyed) socket.end(CLOSE_FRAME);
      finish();
    };

    const tick = async (): Promise<void> => {
      if (entry.busy || finished || socket.destroyed) return;
      entry.busy = true;
      try {
        const status = await options.status(address);
        if (status === undefined || finished) return;
        const pushed = pushedStatus(status);
        if (pushed === undefined) return;
        const json = JSON.stringify(pushed);
        if (json !== entry.sent && !socket.destroyed) {
          entry.sent = json;
          socket.write(textFrame(json));
        }
      } catch (error) {
        report('provisionSocket.status', error);
      } finally {
        entry.busy = false;
      }
    };

    socket.on('error', () => finish());
    socket.on('close', () => finish());
    // The visitor's browser half-closes without a close frame: stop polling and free the slot now.
    socket.on('end', () => {
      finish();
      if (!socket.destroyed) socket.destroy();
    });
    socket.on('data', (chunk: Buffer) => {
      if (chunk.length === 0) return;
      const opcode = chunk[0]! & 0x0f;
      if (opcode === OPCODE_CLOSE) close();
      else if (opcode === OPCODE_PING && !socket.destroyed) socket.write(PONG_FRAME);
    });
    age = setTimeout(close, limits.maxAgeMs);
    poll = setInterval(() => void tick(), limits.pollMs);
    if (head.length > 0) socket.unshift(head);
    void tick();
  };

  return {
    open: () => live.size,
    async handleUpgrade(request, socket, head) {
      // Listen from the moment of the upgrade: a reset during the session lookup must not be an unhandled 'error'.
      socket.on('error', () => {
        if (!socket.destroyed) socket.destroy();
      });
      let path: string;
      try {
        path = new URL(request.url ?? '/', options.publicOrigin).pathname;
      } catch {
        return refuse(socket, 400, 'Bad Request');
      }
      if (path !== PROVISION_SOCKET_PATH) return refuse(socket, 404, 'Not Found');

      const upgrade = request.headers.upgrade;
      const connection = request.headers.connection;
      const key = request.headers['sec-websocket-key'];
      const handshake =
        request.method === 'GET' &&
        typeof upgrade === 'string' &&
        upgrade.toLowerCase() === 'websocket' &&
        typeof connection === 'string' &&
        /\bupgrade\b/i.test(connection) &&
        request.headers['sec-websocket-version'] === '13' &&
        typeof key === 'string' &&
        Buffer.from(key, 'base64').length === 16;
      if (!handshake) return refuse(socket, 400, 'Bad Request');
      // A browser sends the page's origin on every socket. Another site's page is refused here,
      // so the signed-in cookie cannot carry it into this socket.
      if (request.headers.origin !== allowedOrigin) return refuse(socket, 403, 'Forbidden');

      let session: { readonly address: string } | undefined;
      try {
        session = await options.session(request);
      } catch (error) {
        report('session', error);
        return refuse(socket, 503, 'Service Unavailable');
      }
      if (session === undefined) return refuse(socket, 401, 'Unauthorized');
      // Gone while the session was looked up: the 'end' and 'close' listeners are not yet attached, so drop it here.
      if (socket.destroyed || socket.readableEnded) {
        if (!socket.destroyed) socket.destroy();
        return;
      }

      const mine = perAccount.get(session.address) ?? 0;
      if (live.size >= limits.total || mine >= limits.perAccount) {
        return refuse(socket, 503, 'Service Unavailable');
      }
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`
      );
      register(session.address, socket, head);
    },
  };
}
