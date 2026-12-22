// Test rig for the verdict listener: stand-in sidecars on real unix sockets,
// and a real TLS client that checks the listener's pin. Nothing here is linked
// into the listener itself.

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { computeSubjectPublicKeyPin } from '../../verdict-host/tls-identity.js';

export interface Recorded {
  readonly method: string;
  readonly url: string;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: Buffer;
}

// What a stand-in does with one request. `body` is evaluated only when the
// reply is actually sent, so a sidecar can lease hashes at that moment, as the
// real one does. `ignoreClose` makes it reply even after the caller went away.
export interface Plan {
  readonly status: number;
  readonly body?: Buffer | string | (() => Buffer | string);
  readonly delayMs?: number;
  readonly ignoreClose?: boolean;
}

export type Responder = (request: Recorded) => Plan | 'hold';

export interface StandIn {
  readonly socket: string;
  readonly requests: Recorded[];
  close(): Promise<void>;
}

export async function startStandIn(socket: string, respond: Responder): Promise<StandIn> {
  const requests: Recorded[] = [];
  const timers = new Set<NodeJS.Timeout>();
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const recorded: Recorded = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks),
      };
      requests.push(recorded);
      const plan = respond(recorded);
      if (plan === 'hold') return;
      let gone = false;
      res.on('close', () => {
        if (!res.writableFinished) gone = true;
      });
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (gone && plan.ignoreClose !== true) return;
        const body = typeof plan.body === 'function' ? plan.body() : (plan.body ?? '');
        res.writeHead(plan.status, { 'content-type': 'application/json' });
        res.end(body);
      }, plan.delayMs ?? 0);
      timers.add(timer);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socket, () => {
      server.off('error', reject);
      resolve();
    });
  });
  return {
    socket,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        for (const timer of timers) clearTimeout(timer);
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

export function makeHopRoot(): string {
  // Short on purpose: a unix socket path is capped near 104 bytes on macOS.
  return fs.mkdtempSync(path.join(os.tmpdir(), 'vl-'));
}

export function slotSocket(hopRoot: string, slot: number): string {
  const dir = path.join(hopRoot, `slot-${slot}`);
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, 'inbound.sock');
}

export interface PinnedResponse {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: Buffer;
}

export interface PinnedCall {
  readonly response: Promise<PinnedResponse>;
  abort(): void;
}

export interface PinnedOptions {
  readonly port: number;
  readonly certFile: string;
  readonly pin: string;
  readonly method: 'GET' | 'POST';
  readonly urlPath: string;
  readonly headers?: http.OutgoingHttpHeaders;
  readonly body?: Buffer;
  readonly maxVersion?: 'TLSv1.2' | 'TLSv1.3';
}

// A real TLS client. The listener's certificate is self-signed, so the trust
// anchor is that certificate itself, and the identity check is the pin.
export function pinnedRequest(options: PinnedOptions): PinnedCall {
  let abortRequest: () => void = () => {};
  const response = new Promise<PinnedResponse>((resolve, reject) => {
    const req = https.request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.urlPath,
        headers: options.headers,
        agent: false,
        ca: fs.readFileSync(options.certFile),
        minVersion: 'TLSv1.2',
        maxVersion: options.maxVersion ?? 'TLSv1.3',
        rejectUnauthorized: true,
        checkServerIdentity: (_name, peer) => {
          const pem = new crypto.X509Certificate(peer.raw).toString();
          return computeSubjectPublicKeyPin(pem) === options.pin
            ? undefined
            : new Error('the certificate shown is not the pinned identity');
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) })
        );
        res.on('error', reject);
      }
    );
    abortRequest = () => req.destroy();
    req.on('error', reject);
    req.end(options.body);
  });
  // A call the test aborts rejects here, and the test that aborted it does not
  // await that rejection. Marking it handled keeps it from being reported as
  // unhandled; a caller that does await the response still gets the rejection.
  response.catch(() => undefined);
  return { response, abort: () => abortRequest() };
}

export function batchId(label: string): string {
  return `batch-${label}-${'x'.repeat(16)}`;
}

export function hashesFor(prefix: string, count: number): string[] {
  return Array.from({ length: count }, (_, index) => `${prefix}${index}`);
}

export function replyBody(batch: string, hashes: readonly string[]): Buffer {
  return Buffer.from(JSON.stringify({ v: 1, batch, hashes }));
}

export const EMPTY_REPLY = Buffer.from(JSON.stringify({ v: 1, hashes: [] }));
