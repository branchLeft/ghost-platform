import { request } from 'node:http';
import { connect } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FingerprintOutcome } from '../../src/reader/fingerprint-pool.js';
import { answerOf, createReaderServer, type FingerprintSource } from '../../src/reader/server.js';
import { readerSettings, ReaderConfigError } from '../../src/reader/config.js';
import { samplePicture } from '../../src/reader/self-test.js';

// The contract over a real unix socket in a temporary folder. The pool is a stand-in
// that returns the outcome each test asks for; the real child is in compiled-reader.test.ts.

const HASH = 'LEsRNAAAggBVSyxLETSCABE0LEsRNFVLETQsS14BETQ=';

interface Reply {
  readonly status: number;
  readonly body: string;
}

let dir = '';
let server: Server | undefined;
let socketPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'reader-socket-'));
  socketPath = join(dir, 'reader.sock');
});

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
  await rm(dir, { recursive: true, force: true });
});

function start(
  outcome: FingerprintOutcome | 'throw' | 'hang',
  maxBytes = 1024 * 1024,
  healthy = true
): Promise<void> {
  const pool: FingerprintSource = {
    hasPlace: () => true,
    fingerprint: () => {
      if (outcome === 'throw') return Promise.reject(new Error('child could not run'));
      if (outcome === 'hang') return new Promise<FingerprintOutcome>(() => undefined);
      return Promise.resolve(outcome);
    },
  };
  server = createReaderServer({ pool, maxBytes, selfTest: async () => healthy });
  return new Promise((resolve) => server?.listen(socketPath, () => resolve()));
}

function call(
  method: string,
  path: string,
  body?: Buffer,
  headers: Record<string, string> = {}
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath,
        method,
        path,
        headers: body ? { 'content-length': String(body.length), ...headers } : headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') })
        );
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

const POST = '/v1/fingerprints';
const PICTURE = Buffer.from('bytes of a picture, which the stand-in does not read');

describe('a file read gives one fingerprint for each picture', () => {
  it('answers 200 read with the fingerprints in the contract field names', async () => {
    await start({
      ok: true,
      prints: [
        { hash: HASH, quality: 42 },
        { hash: HASH, quality: 7 },
      ],
    });
    const reply = await call('POST', POST, PICTURE);
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.body)).toEqual({
      result: 'read',
      fingerprints: [
        { hash: HASH, quality: 42 },
        { hash: HASH, quality: 7 },
      ],
    });
  });
});

describe('a refusal is the file’s own fault and is answered as one', () => {
  it.each([
    [{ ok: false, reason: 'refused-by-child', detail: 'not-an-image' }, 'unreadable'],
    [{ ok: false, reason: 'refused-by-child', detail: 'unreadable' }, 'unreadable'],
    [{ ok: false, reason: 'refused-by-child', detail: 'too-large' }, 'too-large'],
    [{ ok: false, reason: 'refused-by-child', detail: 'too-many' }, 'too-many'],
    [{ ok: false, reason: 'timeout' }, 'unreadable'],
    [{ ok: false, reason: 'crashed' }, 'unreadable'],
    [{ ok: false, reason: 'bad-answer' }, 'unreadable'],
    [{ ok: false, reason: 'empty' }, 'unreadable'],
    [{ ok: false, reason: 'too-large' }, 'too-large'],
  ] as const)('answers %j as refused %s', async (outcome, kind) => {
    await start(outcome as FingerprintOutcome);
    const reply = await call('POST', POST, PICTURE);
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.body)).toEqual({ result: 'refused', kind });
  });

  it('answers a file over the picture limit as too-large, without reading it', async () => {
    await start({ ok: true, prints: [{ hash: HASH, quality: 1 }] }, 8);
    const reply = await call('POST', POST, Buffer.alloc(9));
    expect(JSON.parse(reply.body)).toEqual({ result: 'refused', kind: 'too-large' });
  });
});

describe('busy, and no answer', () => {
  it('answers 503 busy when no place is free', async () => {
    await start({ ok: false, reason: 'queue-full' });
    const reply = await call('POST', POST, PICTURE);
    expect(reply.status).toBe(503);
    expect(JSON.parse(reply.body)).toEqual({ result: 'busy' });
  });

  it('gives no answer when the reader cannot run its child, or the pool is closed', async () => {
    await start({ ok: false, reason: 'no-child' });
    expect((await call('POST', POST, PICTURE)).status).toBe(500);
  });

  it('gives no answer when the pool throws', async () => {
    await start('throw');
    expect((await call('POST', POST, PICTURE)).status).toBe(500);
  });

  it('refuses a request with no Content-Length, with no answer', async () => {
    await start({ ok: true, prints: [{ hash: HASH, quality: 1 }] });
    // A chunked body carries no Content-Length, which a client may not send to this route.
    const status = await new Promise<string>((resolve, reject) => {
      const sock = connect(socketPath);
      let text = '';
      sock.on('data', (c: Buffer) => (text += c.toString('latin1')));
      sock.on('error', reject);
      sock.on('close', () => resolve(text.split(' ')[1] ?? 'none'));
      sock.write(
        `POST ${POST} HTTP/1.1\r\nHost: reader\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n0\r\n\r\n`
      );
    });
    expect(status).toBe('411');
  });

  it('answers nothing when the body is shorter than it declared', async () => {
    await start({ ok: true, prints: [{ hash: HASH, quality: 1 }] });
    const outcome = await new Promise<string>((resolve) => {
      const req = request(
        { socketPath, method: 'POST', path: POST, headers: { 'content-length': '50' } },
        (res) => {
          res.resume();
          res.on('end', () => resolve(`status ${res.statusCode}`));
        }
      );
      req.on('error', () => resolve('no answer'));
      req.write(Buffer.from('short'));
      req.end();
      setTimeout(() => req.destroy(), 300);
    });
    expect(outcome).not.toMatch(/^status 200/);
  });
});

describe('health and routes', () => {
  it('answers /healthz 200 once the start-up picture is read', async () => {
    await start({ ok: true, prints: [] }, undefined, true);
    expect((await call('GET', '/healthz')).status).toBe(200);
  });

  it('answers /healthz 503 when the start-up picture was not read', async () => {
    await start({ ok: true, prints: [] }, undefined, false);
    expect((await call('GET', '/healthz')).status).toBe(503);
  });

  it('answers any other route 404', async () => {
    await start({ ok: true, prints: [] });
    expect((await call('GET', '/v1/other')).status).toBe(404);
  });
});

describe('the pool outcome maps to exactly one answer', () => {
  it('maps every reason the pool gives', () => {
    expect(answerOf({ ok: false, reason: 'queue-full' })[0]).toBe(503);
    expect(answerOf({ ok: false, reason: 'closed' })[0]).toBe(500);
    expect(answerOf({ ok: false, reason: 'no-child' })[0]).toBe(500);
    expect(answerOf({ ok: false, reason: 'memory' })).toEqual([
      200,
      { result: 'refused', kind: 'unreadable' },
    ]);
  });
});

describe('settings and the refusal to start beside a key', () => {
  it('uses the socket path the setting names, or the default', () => {
    expect(readerSettings({ PICTURE_READER_SOCKET: '/tmp/x.sock' })).toEqual({
      socketPath: '/tmp/x.sock',
    });
    expect(readerSettings({})).toEqual({ socketPath: '/run/picture-reader/reader.sock' });
  });

  it('refuses a relative socket path', () => {
    expect(() => readerSettings({ PICTURE_READER_SOCKET: 'reader.sock' })).toThrow(
      ReaderConfigError
    );
  });

  it.each([
    'STORAGE_GATEWAY_UPSTREAM_SECRET_FILE',
    'STORAGE_GATEWAY_TLS_KEY_FILE',
    'AWS_SECRET_ACCESS_KEY',
    'STORAGE_GATEWAY_PROFILE',
  ])('refuses to start with %s set, and names it without its value', (name) => {
    const env = { [name]: 'a-value-that-must-not-appear' };
    try {
      readerSettings(env);
      throw new Error('expected a refusal');
    } catch (error) {
      expect(error).toBeInstanceOf(ReaderConfigError);
      expect((error as Error).message).toContain(name);
      expect((error as Error).message).not.toContain('a-value-that-must-not-appear');
    }
  });

  it('builds a start-up picture the reader can read', () => {
    expect(samplePicture().subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  });
});
