// The inbound listener's refusals and limits, with the queue and the signature
// check faked so each answer is its own.
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const {
  startInbound,
  PENDING_PATH,
  VERDICTS_PATH,
  MAX_BODY_BYTES,
} = require('../../verdict-host/inbound.js');

let dir;
let server;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'inbound-limits-'));
});

afterEach(async () => {
  await server?.close();
  server = undefined;
  await fs.rm(dir, { recursive: true, force: true });
});

function fakeQueue() {
  const queue = new EventEmitter();
  queue.lease = () => null;
  queue.batchHashes = () => null;
  queue.settle = () => false;
  return queue;
}

async function start(over = {}) {
  const stat = await fs.stat(dir);
  server = await startInbound({
    queue: fakeQueue(),
    authenticate: () => ({ ok: true }),
    socketPath: path.join(dir, 's'),
    socketUid: process.geteuid(),
    hopGid: stat.gid,
    holdMs: 20,
    tickMs: 5,
    logger: { error: () => {} },
    ...over,
  });
}

function call(method, url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { socketPath: path.join(dir, 's'), method, path: url, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString() })
        );
      }
    );
    req.on('error', reject);
    req.end(body);
  });
}

describe('the inbound listener', () => {
  it('answers 404 to any other route, and 400 to a poll with a body', async () => {
    await start();
    expect((await call('GET', '/else')).status).toBe(404);
    expect((await call('GET', PENDING_PATH, 'x', { 'content-length': '1' })).status).toBe(400);
  });

  it('refuses a body over the limit, declared or sent in pieces', async () => {
    await start();
    const big = Buffer.alloc(MAX_BODY_BYTES + 1);
    const declared = await call('POST', VERDICTS_PATH, big, {
      'content-length': String(big.length),
    }).catch((err) => err.code);
    const chunked = await call('POST', VERDICTS_PATH, big, {
      'transfer-encoding': 'chunked',
    }).catch((err) => err.code);
    for (const answer of [declared, chunked]) {
      expect([413, 'EPIPE', 'ECONNRESET']).toContain(answer.status ?? answer);
    }
  });

  it('answers 401 to a request the signature check refuses', async () => {
    await start({ authenticate: () => ({ ok: false, reason: 'signature' }) });
    expect((await call('GET', PENDING_PATH)).status).toBe(401);
  });

  it('holds only so many polls, and ends a held one empty', async () => {
    await start({ maxHeldPolls: 0 });
    expect((await call('GET', PENDING_PATH)).status).toBe(503);
    await server.close();
    await start();
    expect(JSON.parse((await call('GET', PENDING_PATH)).text).hashes).toEqual([]);
  });

  it('answers 400 to a post it cannot read', async () => {
    await start();
    expect((await call('POST', VERDICTS_PATH, '{not json')).status).toBe(400);
  });

  it('answers 500 when handling a request throws', async () => {
    await start({
      authenticate: () => {
        throw new Error('boom');
      },
    });
    expect((await call('GET', PENDING_PATH)).status).toBe(500);
  });

  it('does not start on a socket owned by another group than the hop group', async () => {
    await expect(start({ hopGid: 2 ** 30 })).rejects.toThrow('the inbound socket is owned by');
  });
});
