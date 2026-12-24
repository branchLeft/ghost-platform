import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { chmod } from 'node:fs/promises';
import type { FingerprintOutcome } from './fingerprint-pool.js';

/**
 * The reader's HTTP surface, over a unix socket. The contract (the picture-reader
 * contract in the side-session notes, fixed) in short:
 *
 *   POST /v1/fingerprints  body = the file's bytes, Content-Length required
 *     200 {"result":"read","fingerprints":[{"hash","quality"}...]}  one per picture
 *     200 {"result":"refused","kind":"unreadable"|"too-large"|"too-many"}  the file's fault
 *     503 {"result":"busy"}                                          no place free
 *     anything else (411, 500, a socket cut) is no answer to the gateway
 *   GET /healthz  200 once a small picture made at start was read; 503 before that
 *
 * Nothing is logged here for a file: no name, folder, hash or result of one picture.
 */

export interface FingerprintSource {
  fingerprint(bytes: Buffer, signal?: AbortSignal): Promise<FingerprintOutcome>;
  hasPlace(): boolean;
}

export interface ReaderServerOptions {
  readonly pool: FingerprintSource;
  /** The most bytes one file may carry: the gateway's picture limit. A larger declared length is refused as too-large. */
  readonly maxBytes: number;
  /** Reads the start-up picture through the pool; true once it is read. */
  readonly selfTest: () => Promise<boolean>;
}

const FINGERPRINTS = '/v1/fingerprints';

export function createReaderServer(options: ReaderServerOptions): Server {
  let healthy = false;
  const refresh = async (): Promise<boolean> => {
    healthy = await options.selfTest().catch(() => false);
    return healthy;
  };
  // The self-test runs at start, so /healthz can answer from the first request.
  void refresh();

  return createServer((request, response) => {
    const path = request.url ?? '';
    if (request.method === 'GET' && path === '/healthz') {
      if (healthy) return send(response, 200, { status: 'ok' });
      // Not yet healthy: ask again, so a reader that started before its child could run recovers on its own.
      void refresh().then((ok) =>
        send(response, ok ? 200 : 503, { status: ok ? 'ok' : 'starting' })
      );
      return;
    }
    if (request.method === 'POST' && path === FINGERPRINTS) {
      return fingerprintRequest(request, response, options);
    }
    request.resume();
    send(response, 404, { result: 'error' });
  });
}

/** The self-test: the start-up picture read through the pool, true when it gets prints back. */
export function selfTestSource(pool: FingerprintSource, picture: Buffer): () => Promise<boolean> {
  return async () => {
    const outcome = await pool.fingerprint(picture);
    return outcome.ok && outcome.prints.length > 0;
  };
}

function fingerprintRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: ReaderServerOptions
): void {
  const declared = request.headers['content-length'];
  if (typeof declared !== 'string' || !/^\d+$/.test(declared)) {
    request.resume();
    return send(response, 411, { result: 'error' });
  }
  const length = Number(declared);
  if (length > options.maxBytes) {
    request.resume();
    return send(response, 200, { result: 'refused', kind: 'too-large' });
  }
  // A place first, then the body: with no place free, no byte of the file is read.
  if (!options.pool.hasPlace()) {
    request.resume();
    return send(response, 503, { result: 'busy' });
  }
  // The sender going away stops the file's child and gives its place back.
  const gone = new AbortController();
  response.on('close', () => {
    if (!response.writableEnded) gone.abort();
  });

  const chunks: Buffer[] = [];
  let received = 0;
  request.on('data', (chunk: Buffer) => {
    received += chunk.length;
    if (received <= length) chunks.push(chunk);
  });
  request.on('error', () => undefined);
  request.on('end', () => {
    if (received !== length) return send(response, 400, { result: 'error' });
    const bytes = Buffer.concat(chunks, length);
    options.pool
      .fingerprint(bytes, gone.signal)
      .then((outcome) => send(response, ...answerOf(outcome)))
      .catch(() => send(response, 500, { result: 'error' }));
  });
}

/** The status and body for one outcome of the pool. */
export function answerOf(outcome: FingerprintOutcome): [number, unknown] {
  if (outcome.ok) {
    return [
      200,
      {
        result: 'read',
        fingerprints: outcome.prints.map((p) => ({ hash: p.hash, quality: p.quality })),
      },
    ];
  }
  switch (outcome.reason) {
    case 'queue-full':
      return [503, { result: 'busy' }];
    case 'abandoned':
      // The sender has gone: nothing is read back to it.
      return [499, { result: 'error' }];
    case 'no-child':
    case 'closed':
      return [500, { result: 'error' }];
    case 'too-large':
      return [200, { result: 'refused', kind: 'too-large' }];
    case 'refused-by-child':
      if (outcome.detail === 'too-large') return [200, { result: 'refused', kind: 'too-large' }];
      if (outcome.detail === 'too-many') return [200, { result: 'refused', kind: 'too-many' }];
      return [200, { result: 'refused', kind: 'unreadable' }];
    default:
      // empty, timeout, crashed, bad-answer, memory: the file's child could not read it.
      return [200, { result: 'refused', kind: 'unreadable' }];
  }
}

function send(response: ServerResponse, status: number, body: unknown): void {
  if (response.headersSent) return;
  const text = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(text),
    connection: 'close',
  });
  response.end(text);
}

/**
 * Listens on the unix socket and sets its mode to 0660 once it listens: the socket's owner and its
 * group may connect, and nobody else. The gateway, a different user in the same group, connects so.
 */
export function listenAt(server: Server, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => {
      server.off('error', reject);
      chmod(path, 0o660).then(() => resolve(), reject);
    });
  });
}
