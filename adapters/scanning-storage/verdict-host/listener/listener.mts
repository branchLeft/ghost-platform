// The verdict inbound route: one listener per machine. The safety service
// dials it over TLS 1.3 on the machine's private address and it passes the two
// channel routes to the right site's sidecar over that sidecar's hop socket.
//
// It holds no authority. It checks no signature, rewrites no body, and stores
// no reply: a reply is relayed only to the poll it answers. Each sidecar still
// checks every request it is given.

import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { BATCH_ID, CHANNEL_VERSION } from '../verdicts-body.js';
import { ensureTlsIdentity } from '../tls-identity.js';

export const PENDING_PATH = '/safety/v1/pending';
export const VERDICTS_PATH = '/safety/v1/verdicts';
export const MAX_BODY_BYTES = 256 * 1024;
export const MAX_HASHES = 500;
// How long a batch stays routable: the sidecar's lease length.
export const BATCH_LEASE_MS = 120_000;
export const SIDECAR_SOCKET_NAME = 'inbound.sock';
const SLOT_DIRECTORY = /^slot-[1-9][0-9]{0,9}$/;
const REQUEST_TIMEOUT_MS = 10_000;
const KEEP_ALIVE_TIMEOUT_MS = 5_000;
const MAX_HEADERS_COUNT = 32;
// Headers that describe one connection, not the request: never forwarded.
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade']);
// Concurrent connections, and the time a client has to finish its TLS handshake.
export const MAX_CONNECTIONS = 32;
export const TLS_HANDSHAKE_TIMEOUT_MS = 10_000;
// O_PATH is absent from Node's fs.constants, so it stays numeric: the Linux
// open(2) value 0o10000000, the same on x86-64 and arm64 (asm-generic fcntl).
const O_PATH = 0o10000000;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW;
const PROC_SELF_FD = '/proc/self/fd/';

export interface ListenerLogger {
  error(message: string): void;
}

export interface StartListenerOptions {
  readonly hopRoot: string;
  readonly host: string;
  readonly port: number;
  readonly tlsCertFile: string;
  readonly tlsKeyFile: string;
  readonly sidecarTimeoutMs: number;
  readonly now?: () => number;
  readonly logger?: ListenerLogger;
  // The uid a slot's socket must be owned by. Production leaves it to the
  // slot's directory name; a test that cannot create sockets as another uid
  // supplies its own.
  readonly ownerOf?: (slotDirectory: string) => number;
  readonly maxConnections?: number;
  readonly handshakeTimeoutMs?: number;
  // A test's injection point: called after a hop socket has been checked and
  // pinned, and before it is dialled.
  readonly beforeDial?: (socket: string) => void;
}

export interface RunningListener {
  readonly address: { address: string; port: number };
  readonly tlsPin: string;
  close(): Promise<void>;
}

// A sidecar's answer, as the listener received it: status and the body bytes,
// unchanged. `null` in place of one means no usable answer from that sidecar.
interface SidecarReply {
  readonly socket: string;
  readonly status: number;
  readonly body: Buffer;
}

// One request sent to one sidecar. `done` settles once, with the reply or null.
interface SidecarCall {
  readonly socket: string;
  readonly done: Promise<SidecarReply | null>;
  abort(): void;
}

interface ReadReply {
  readonly batch: string | undefined;
  readonly hashes: readonly string[];
}

interface BatchRoute {
  readonly socket: string;
  readonly expiresAt: number;
}

type PollAnswer =
  | { readonly kind: 'hashes'; readonly reply: SidecarReply; readonly batch: string; readonly socket: string }
  | { readonly kind: 'empty'; readonly reply: SidecarReply }
  | { readonly kind: 'refused'; readonly reply: SidecarReply }
  | { readonly kind: 'none' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// The shape a sidecar's reply must have before it is relayed. Anything else is
// dropped, and the sidecar's hashes stay queued on its side.
export function readReply(body: Buffer): ReadReply | null {
  if (body.length > MAX_BODY_BYTES) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(body.toString('utf8'));
  } catch {
    return null;
  }
  if (!isRecord(payload)) return null;
  if (!Object.keys(payload).every((key) => key === 'v' || key === 'batch' || key === 'hashes')) {
    return null;
  }
  if (payload.v !== CHANNEL_VERSION) return null;
  const { hashes } = payload;
  if (!Array.isArray(hashes) || hashes.length > MAX_HASHES) return null;
  if (!hashes.every((hash): hash is string => typeof hash === 'string')) return null;
  if (hashes.length === 0) {
    return payload.batch === undefined ? { batch: undefined, hashes: [] } : null;
  }
  if (typeof payload.batch !== 'string' || !BATCH_ID.test(payload.batch)) return null;
  return { batch: payload.batch, hashes };
}

// The batch a POST names, or null when the body does not read one.
export function batchOf(body: Buffer): string | null {
  let payload: unknown;
  try {
    payload = JSON.parse(body.toString('utf8'));
  } catch {
    return null;
  }
  if (!isRecord(payload) || typeof payload.batch !== 'string') return null;
  return BATCH_ID.test(payload.batch) ? payload.batch : null;
}

// The uid that owns a slot's socket: a slot's directory is named for its uid,
// `slot-<uid>`, and the sidecar makes its socket as that uid.
export function slotUidOf(slotDirectory: string): number {
  return Number(slotDirectory.slice('slot-'.length));
}

// The sidecars on this machine: each slot's own directory, inside the hop
// volume, holding its socket. Read at every poll, so a new site joins at its
// first poll and needs no restart.
//
// A socket is used only if it is a real socket, found by lstat so that a
// symbolic link is never followed, and owned by the slot's uid. Without that,
// one site's directory could hold a link to another site's socket and the
// listener would hand that site's polls to the wrong sidecar.
export function sidecarSockets(
  hopRoot: string,
  ownerOf: (slotDirectory: string) => number = slotUidOf
): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(hopRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const sockets: string[] = [];
  for (const entry of entries) {
    if (!SLOT_DIRECTORY.test(entry.name)) continue;
    const slotDir = path.join(hopRoot, entry.name);
    const socket = path.join(slotDir, SIDECAR_SOCKET_NAME);
    try {
      if (!fs.lstatSync(slotDir).isDirectory()) continue;
      const made = fs.lstatSync(socket);
      if (!made.isSocket()) continue;
      if (made.uid !== ownerOf(entry.name)) continue;
      sockets.push(socket);
    } catch {
      // Not there: that sidecar is not up, and is simply not asked.
    }
  }
  return sockets;
}

// The paths of hop sockets this process has pinned and not yet released. The
// egress guard lets a connect through to a /proc/self/fd name only if it is one
// of these, so the listener's own hop sockets are the only thing it dials.
const livePins = new Set<string>();

export function isPinnedHopPath(target: string): boolean {
  return livePins.has(target);
}

// Pinning needs Linux /proc. Anywhere else the listener refuses to start.
export function hopPinningAvailable(): boolean {
  return process.platform === 'linux' && fs.existsSync('/proc/self/fd');
}

export interface PinnedSocket {
  // The path that was checked, for the reply and the batch route.
  readonly socket: string;
  // What is dialled: /proc/self/fd/<n>, the open file the check was made on.
  readonly dialPath: string;
  release(): void;
}

// Opens a hop socket without following a link, checks the open file (not the
// path), and returns a name that dials that file. A path can be swapped after
// it is checked; the open file cannot, so the dial reaches what was checked.
// Null if the path is not a real socket owned by the uid, or the platform
// cannot pin. There is no fallback to dialling by path.
export function pinSocket(
  socket: string,
  ownerUid: number,
  beforeDial?: (socket: string) => void
): PinnedSocket | null {
  if (!hopPinningAvailable()) return null;
  let fd: number;
  try {
    fd = fs.openSync(socket, O_PATH | O_NOFOLLOW);
  } catch {
    return null;
  }
  let kept = false;
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isSocket() || opened.uid !== ownerUid) return null;
    beforeDial?.(socket);
    const dialPath = `${PROC_SELF_FD}${fd}`;
    let released = false;
    livePins.add(dialPath);
    kept = true;
    return {
      socket,
      dialPath,
      release: () => {
        if (released) return;
        released = true;
        livePins.delete(dialPath);
        fs.closeSync(fd);
      },
    };
  } catch {
    return null;
  } finally {
    if (!kept) fs.closeSync(fd);
  }
}

function forwardedHeaders(headers: http.IncomingHttpHeaders, bodyLength: number): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP.has(name) || name === 'content-length') continue;
    out[name] = value;
  }
  out['content-length'] = bodyLength;
  return out;
}

// Asks one sidecar over its hop socket. The reply is collected whole, up to the
// body limit, and handed back unchanged.
export function callSidecar(
  pin: PinnedSocket,
  method: 'GET' | 'POST',
  urlPath: string,
  headers: http.OutgoingHttpHeaders,
  body: Buffer,
  timeoutMs: number
): SidecarCall {
  const socket = pin.socket;
  let settle: (reply: SidecarReply | null) => void = () => {};
  const done = new Promise<SidecarReply | null>((resolve) => {
    settle = resolve;
  });
  const req = http.request({ socketPath: pin.dialPath, path: urlPath, method, headers, agent: false }, (res) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let oversize = false;
    res.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        oversize = true;
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    res.on('end', () => {
      if (oversize) settle(null);
      else settle({ socket, status: res.statusCode ?? 0, body: Buffer.concat(chunks) });
    });
    res.on('error', () => settle(null));
  });
  req.on('error', () => settle(null));
  req.on('close', () => settle(null));
  // The pinned fd must outlive the connect() call: a closed number can be
  // reused, and the dial name would then reach another file. The 'socket'
  // event comes after the connect was made; a request that never got a socket
  // never connects, so its 'close' is also safe.
  req.once('socket', () => pin.release());
  req.on('close', () => pin.release());
  const timer = setTimeout(() => {
    settle(null);
    req.destroy();
  }, timeoutMs);
  void done.then(() => clearTimeout(timer));
  req.end(body);
  return {
    socket,
    done,
    abort: () => {
      settle(null);
      req.destroy();
    },
  };
}

// First answer wins. A reply with hashes is chosen at once and every other
// call is aborted; its late reply, if one comes, is never read. Empty and
// refused answers wait for the rest, so a sidecar with hashes is not passed by.
export async function fanOut(calls: readonly SidecarCall[]): Promise<PollAnswer> {
  let empty: SidecarReply | undefined;
  let refused: SidecarReply | undefined;
  let refusals = 0;
  const live = new Map<number, Promise<{ index: number; reply: SidecarReply | null }>>();
  calls.forEach((call, index) => {
    live.set(
      index,
      call.done.then((reply) => ({ index, reply }))
    );
  });
  try {
    while (live.size > 0) {
      const { index, reply } = await Promise.race(live.values());
      live.delete(index);
      if (reply === null) continue;
      if (reply.status === 401) {
        refusals += 1;
        refused ??= reply;
        continue;
      }
      if (reply.status !== 200) continue;
      const read = readReply(reply.body);
      if (read === null) continue;
      if (read.hashes.length > 0 && read.batch !== undefined) {
        return { kind: 'hashes', reply, batch: read.batch, socket: reply.socket };
      }
      empty ??= reply;
    }
    if (empty !== undefined) return { kind: 'empty', reply: empty };
    // A 401 is relayed only when every sidecar refused. One silent or failed
    // sidecar makes it 503, as the PR body says.
    if (refused !== undefined && refusals === calls.length) return { kind: 'refused', reply: refused };
    return { kind: 'none' };
  } finally {
    for (const call of calls) call.abort();
  }
}

function sendRaw(res: http.ServerResponse, status: number, body: Buffer): void {
  if (status === 204 || status === 304) {
    res.writeHead(status).end();
    return;
  }
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': body.length,
  });
  res.end(body);
}

export async function startListener(options: StartListenerOptions): Promise<RunningListener> {
  // First: this listener dials hop sockets only through /proc, so it cannot
  // run anywhere else. It refuses rather than dial by path.
  if (!hopPinningAvailable()) {
    throw new Error('the verdict listener pins hop sockets through Linux /proc; this platform has none');
  }
  const now = options.now ?? Date.now;
  const logger: ListenerLogger = options.logger ?? console;
  const ownerOf = options.ownerOf ?? slotUidOf;
  // A socket's slot is its directory's name, so its owner is that slot's uid.
  const ownerOfSocket = (socket: string): number => ownerOf(path.basename(path.dirname(socket)));
  // First, so a refused identity leaves nothing open. The key stays in this
  // function; only the pin leaves it.
  const identity = ensureTlsIdentity({
    certFile: options.tlsCertFile,
    keyFile: options.tlsKeyFile,
    now,
  });
  const batches = new Map<string, BatchRoute>();
  let pollInFlight = false;

  const pruneBatches = (): void => {
    const current = now();
    for (const [batch, route] of batches) {
      if (route.expiresAt <= current) batches.delete(batch);
    }
  };

  const readBody = (req: http.IncomingMessage, res: http.ServerResponse): Promise<Buffer | null> =>
    new Promise((resolve) => {
      const declared = Number(req.headers['content-length']);
      if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
        res.writeHead(413, { connection: 'close' }).end(() => req.destroy());
        resolve(null);
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      req.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > MAX_BODY_BYTES) {
          if (!res.headersSent) {
            res.writeHead(413, { connection: 'close' }).end(() => req.destroy());
          } else {
            req.destroy();
          }
          resolve(null);
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', () => resolve(null));
    });

  const servePoll = async (req: http.IncomingMessage, res: http.ServerResponse, body: Buffer) => {
    if (body.length > 0) {
      res.writeHead(400).end();
      return;
    }
    if (pollInFlight) {
      res.writeHead(503).end();
      return;
    }
    pollInFlight = true;
    try {
      pruneBatches();
      const sockets = sidecarSockets(options.hopRoot, ownerOf);
      const pins: PinnedSocket[] = [];
      for (const socket of sockets) {
        const pin = pinSocket(socket, ownerOfSocket(socket), options.beforeDial);
        if (pin !== null) pins.push(pin);
      }
      if (pins.length === 0) {
        res.writeHead(503).end();
        return;
      }
      const headers = forwardedHeaders(req.headers, 0);
      const calls = pins.map((pin) =>
        callSidecar(pin, 'GET', PENDING_PATH, headers, Buffer.alloc(0), options.sidecarTimeoutMs)
      );
      // A caller that went away is not served: every held poll is let go, so
      // the sidecars keep their hashes queued.
      const onClose = (): void => {
        for (const call of calls) call.abort();
      };
      res.on('close', onClose);
      const answer = await fanOut(calls);
      res.off('close', onClose);
      if (res.destroyed || res.writableEnded) return;
      if (answer.kind === 'hashes') {
        batches.set(answer.batch, { socket: answer.socket, expiresAt: now() + BATCH_LEASE_MS });
        sendRaw(res, 200, answer.reply.body);
        return;
      }
      if (answer.kind === 'empty') {
        sendRaw(res, 200, answer.reply.body);
        return;
      }
      if (answer.kind === 'refused') {
        sendRaw(res, 401, answer.reply.body);
        return;
      }
      res.writeHead(503).end();
    } finally {
      pollInFlight = false;
    }
  };

  const servePost = async (req: http.IncomingMessage, res: http.ServerResponse, body: Buffer) => {
    const batch = batchOf(body);
    if (batch === null) {
      res.writeHead(400).end();
      return;
    }
    pruneBatches();
    const route = batches.get(batch);
    if (route === undefined) {
      res.writeHead(409).end();
      return;
    }
    // The route names a path; it is pinned again now, so a path swapped since
    // the poll (to a link or another site's socket) is refused, never dialled.
    const pin = pinSocket(route.socket, ownerOfSocket(route.socket), options.beforeDial);
    if (pin === null) {
      res.writeHead(503).end();
      return;
    }
    const headers = forwardedHeaders(req.headers, body.length);
    const call = callSidecar(pin, 'POST', VERDICTS_PATH, headers, body, options.sidecarTimeoutMs);
    const onClose = (): void => call.abort();
    res.on('close', onClose);
    const reply = await call.done;
    res.off('close', onClose);
    if (res.destroyed || res.writableEnded) return;
    if (reply === null) {
      res.writeHead(503).end();
      return;
    }
    sendRaw(res, reply.status, reply.body);
  };

  const onRequest = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const isPoll = req.method === 'GET' && req.url === PENDING_PATH;
    const isPost = req.method === 'POST' && req.url === VERDICTS_PATH;
    if (!isPoll && !isPost) {
      req.resume();
      res.writeHead(404).end();
      return;
    }
    const body = await readBody(req, res);
    if (body === null) return;
    if (isPoll) await servePoll(req, res, body);
    else await servePost(req, res, body);
  };

  const server = https.createServer(
    {
      cert: identity.certificatePem,
      key: identity.privateKeyPem,
      minVersion: 'TLSv1.3',
      handshakeTimeout: options.handshakeTimeoutMs ?? TLS_HANDSHAKE_TIMEOUT_MS,
    },
    (req, res) => {
      onRequest(req, res).catch((err: unknown) => {
        const code = err instanceof Error ? err.name : 'unknown';
        logger.error(`VerdictListener: VERDICT_LISTENER_REQUEST_FAILED error=${code}`);
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    }
  );
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.headersTimeout = REQUEST_TIMEOUT_MS;
  server.maxHeadersCount = MAX_HEADERS_COUNT;
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
  server.maxConnections = options.maxConnections ?? MAX_CONNECTIONS;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const bound = server.address();
  if (bound === null || typeof bound === 'string') {
    throw new Error('the listener is not bound to a TCP address');
  }

  return {
    address: { address: bound.address, port: bound.port },
    tlsPin: identity.pin,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
