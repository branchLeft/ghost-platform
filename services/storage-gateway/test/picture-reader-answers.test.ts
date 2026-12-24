import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createNoAnswerCounter } from '../src/pictures/ask.js';
import { createReaderClient } from '../src/pictures/reader-client.js';

// What the gateway does with an answer it cannot take (review Medium 4 and 5): anything that is not a
// complete 200 settles at once as no answer, and an answer with more than 300 prints, or more bytes
// than 300 prints can need, is no answer and is not read on.

let dir = '';
let server: Server | undefined;
afterEach(async () => {
  await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
  server = undefined;
  if (dir !== '') await rm(dir, { recursive: true, force: true });
  dir = '';
});

async function raw(reply: (sock: Socket) => void): Promise<string> {
  dir = await mkdtemp(join(tmpdir(), 'gw-answer-'));
  const path = join(dir, 'r.sock');
  server = createServer((sock) => {
    let seen = '';
    sock.on('data', (chunk: Buffer) => {
      seen += chunk.toString('latin1');
      if (seen.includes('\r\n\r\n')) reply(sock);
    });
    sock.on('error', () => undefined);
  });
  await new Promise<void>((done) => server?.listen(path, () => done()));
  return path;
}

function answerWith(body: unknown, status = 200): (sock: Socket) => void {
  const text = JSON.stringify(body);
  return (sock) =>
    sock.end(
      `HTTP/1.1 ${status} X\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(text)}\r\nconnection: close\r\n\r\n${text}`
    );
}

const PRINT = 'LEsRNAAAggBVSyxLETSCABE0LEsRNFVLETQsS14BETQ=';

describe('an answer that is not a complete 200 settles at once', () => {
  it('treats a 101 Switching Protocols as no answer, without waiting for the time limit', async () => {
    const path = await raw((sock) =>
      sock.write('HTTP/1.1 101 Switching Protocols\r\nconnection: upgrade\r\nupgrade: x\r\n\r\n')
    );
    const noAnswer = createNoAnswerCounter();
    const started = Date.now();
    const outcome = await createReaderClient({ socketPath: path })(
      Buffer.from('x'),
      new AbortController().signal
    );
    expect(outcome.kind).toBe('no-answer');
    expect(Date.now() - started).toBeLessThan(1000);
    expect(noAnswer.value()).toBe(0);
  }, 10_000);
});

describe('an answer larger than 300 prints can need is no answer', () => {
  it('refuses an answer with 301 fingerprints', async () => {
    const path = await raw(
      answerWith({
        result: 'read',
        fingerprints: Array.from({ length: 301 }, () => ({ hash: PRINT, quality: 1 })),
      })
    );
    const outcome = await createReaderClient({ socketPath: path })(
      Buffer.from('x'),
      new AbortController().signal
    );
    expect(outcome.kind).toBe('no-answer');
  });

  it('refuses an answer whose body is larger than 300 prints can need', async () => {
    const padded = Array.from({ length: 300 }, () => ({
      hash: PRINT,
      quality: 1,
      pad: 'x'.repeat(400),
    }));
    const path = await raw(answerWith({ result: 'read', fingerprints: padded }));
    const outcome = await createReaderClient({ socketPath: path })(
      Buffer.from('x'),
      new AbortController().signal
    );
    expect(outcome.kind).toBe('no-answer');
  });
});

void createHttpServer;
