import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync, crc32 } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { askSafetyService, createNoAnswerCounter } from '../src/pictures/ask.js';
import { judgePrints } from '../src/pictures/judge-prints.js';
import { createReaderClient } from '../src/pictures/reader-client.js';
import { createRefusalCounters } from '../src/pictures/refusals.js';

const ZERO_COUNTS = {
  'service-error': 0,
  'queue-full': 0,
  unreadable: 0,
  'too-large': 0,
  'too-many': 0,
  'not-taken': 0,
} as const;
import { requireInCi } from './support/ci-guard.js';
import { memorySource } from '../src/pictures/source.js';

// The real picture reader and the real safety service, each from its own
// program or container, with generated pictures and a made-up list. Runs only
// in CI: STORAGE_GATEWAY_REAL_SAFETY_IMAGE holds the safety service image's
// digest-qualified reference, and STORAGE_GATEWAY_READER_ENTRY the built reader
// program (its entry file). Everything else here is made up: the lookup service
// is a fake on loopback, and the users and the signing key are random files.

const IMAGE = process.env.STORAGE_GATEWAY_REAL_SAFETY_IMAGE;
const READER_ENTRY = process.env.STORAGE_GATEWAY_READER_ENTRY;
const CONTAINER = `gw-real-safety-${process.pid}`;

requireInCi(
  IMAGE !== undefined && READER_ENTRY !== undefined,
  'STORAGE_GATEWAY_REAL_SAFETY_IMAGE and STORAGE_GATEWAY_READER_ENTRY'
);
const describeReal = IMAGE === undefined || READER_ENTRY === undefined ? describe.skip : describe;

/** A PNG of width x height pixels, every pixel the same colour for this seed: harmless, and read as a real picture. */
function solidPng(width: number, height: number, seed: number): Buffer {
  const be32 = (n: number): Buffer => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n, 0);
    return b;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    return Buffer.concat([be32(data.length), body, be32(crc32(body))]);
  };
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x += 1) {
    row[1 + x * 3] = (seed * 37 + x) & 0xff;
    row[2 + x * 3] = (seed * 91) & 0xff;
    row[3 + x * 3] = (x * 3 + seed) & 0xff;
  }
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  const ihdr = Buffer.concat([be32(width), be32(height), Buffer.from([8, 2, 0, 0, 0])]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

describeReal('the real reader and the real safety service decide a picture', () => {
  let dir = '';
  let lookup: Server;
  let lookupPort = 0;
  let container: ChildProcess | undefined;
  let reader: ChildProcess | undefined;
  let readerSocket = '';
  let safetySocket = '';
  const listed = new Set<string>();

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'gw-real-'));
    await chmod(dir, 0o777);
    await mkdir(join(dir, 'audit'), { mode: 0o777 });
    await chmod(join(dir, 'audit'), 0o777);
    safetySocket = join(dir, 'answer.sock');
    readerSocket = join(dir, 'reader.sock');

    // The made-up list: a lookup that answers 'test' for the hashes listed, and no-known-match for all else.
    lookup = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const asked = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { hashes: string[] })
          .hashes;
        const scanned: Record<string, unknown> = {};
        for (const hash of asked) {
          scanned[hash] = listed.has(hash)
            ? { classification: 'test', match_type: 'near' }
            : { classification: 'no-known-match' };
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ scanned_hashes: scanned }));
      });
    });
    await new Promise<void>((resolve) => lookup.listen(0, '127.0.0.1', () => resolve()));
    lookupPort = (lookup.address() as AddressInfo).port;

    const user = randomBytes(8).toString('hex');
    const pass = randomBytes(16).toString('hex');
    await writeFile(join(dir, 'user'), `${user}\n`, { mode: 0o644 });
    await writeFile(join(dir, 'pass'), `${pass}\n`, { mode: 0o644 });
    await writeFile(join(dir, 'signing.key'), `${randomBytes(32).toString('base64')}\n`, {
      mode: 0o644,
    });
    const gid = process.getgid?.() ?? 0;
    const config = {
      arachnid: {
        baseUrl: `http://127.0.0.1:${lookupPort}`,
        usernameFile: '/run/smoke/user',
        passwordFile: '/run/smoke/pass',
        timeoutMs: 5000,
      },
      channel: { signingKeyFile: '/run/smoke/signing.key' },
      cache: { negativeTtlMs: 60_000 },
      audit: { file: '/run/smoke/audit/audit.log' },
      localAnswer: {
        socketPath: '/run/smoke/answer.sock',
        socketGroupId: gid,
        kind: 'demo',
        safety: { near: true, exact: true },
        deadlineMs: 3000,
      },
      hosts: [
        {
          id: 'made-up-host',
          kind: 'demo',
          safety: { near: true, exact: true },
          endpoint: 'https://made-up-host.example',
          maxHashesPerMinute: 600,
          maxHashesPerDay: 10000,
        },
      ],
    };
    await writeFile(join(dir, 'config.json'), JSON.stringify(config), { mode: 0o644 });

    // --network host so the container reaches the loopback lookup; --group-add so it may set the socket's group.
    container = spawn(
      'docker',
      [
        'run',
        '--rm',
        '--name',
        CONTAINER,
        '--network',
        'host',
        '--user',
        '1000:1000',
        '--group-add',
        String(gid),
        '--volume',
        `${dir}:/run/smoke:rw`,
        '--volume',
        `${join(dir, 'config.json')}:/etc/smoke/config.json:ro`,
        '--env',
        'SAFETY_SERVICE_CONFIG=/etc/smoke/config.json',
        IMAGE as string,
      ],
      { stdio: 'ignore' }
    );
    // The real reader: its own program, with only its socket's path in its environment.
    reader = spawn(process.execPath, [READER_ENTRY as string], {
      // The reader reads only its own socket's path; the gateway's names are refused at its start.
      env: { PICTURE_READER_SOCKET: readerSocket, PATH: process.env.PATH ?? '' },
      stdio: 'ignore',
    });
    for (let i = 0; i < 300 && !(existsSync(safetySocket) && existsSync(readerSocket)); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    expect(existsSync(safetySocket)).toBe(true);
    expect(existsSync(readerSocket)).toBe(true);
  }, 90_000);

  afterAll(async () => {
    spawnSync('docker', ['stop', CONTAINER], { stdio: 'ignore' });
    container?.kill();
    reader?.kill();
    await new Promise<void>((resolve) => lookup?.close(() => resolve()) ?? resolve());
    if (dir !== '') await rm(dir, { recursive: true, force: true });
  });

  it('refuses a listed picture, stores a clean one, and changes no metric for the match', async () => {
    const reading = createReaderClient({ socketPath: readerSocket });
    const listedBytes = solidPng(64, 64, 1);
    const cleanBytes = solidPng(64, 64, 2);
    const listedAnswer = await reading(listedBytes, AbortSignal.timeout(10_000));
    expect(listedAnswer.kind).toBe('read');
    if (listedAnswer.kind !== 'read') return;
    for (const print of listedAnswer.prints) listed.add(print.hash);

    const counts = createRefusalCounters();
    const readerNoAnswer = createNoAnswerCounter();
    const noAnswer = createNoAnswerCounter();
    const options = {
      reader: reading,
      check: askSafetyService({
        socketPath: safetySocket,
        timeoutMs: 5000,
        counter: noAnswer,
      }),
      counts,
      readerNoAnswer,
      deadlineMs: 15_000,
    };
    expect(await judgePrints(memorySource(listedBytes), options)).toBe('refused');
    expect(await judgePrints(memorySource(cleanBytes), options)).toBe('clean');
    // The match is one not-taken and nothing else: no kind that names a match, no no-answer. The clean picture counts nothing.
    expect(counts.snapshot()).toEqual({ ...ZERO_COUNTS, 'not-taken': 1 });
    expect(noAnswer.value()).toBe(0);
    expect(readerNoAnswer.value()).toBe(0);
  }, 60_000);

  it('refuses every picture once the safety service is stopped, counted as no answer', async () => {
    spawnSync('docker', ['stop', CONTAINER], { stdio: 'ignore' });
    const counts = createRefusalCounters();
    const noAnswer = createNoAnswerCounter();
    const options = {
      reader: createReaderClient({ socketPath: readerSocket }),
      check: askSafetyService({
        socketPath: safetySocket,
        timeoutMs: 2000,
        counter: noAnswer,
      }),
      counts,
      deadlineMs: 15_000,
    };
    expect(await judgePrints(memorySource(solidPng(64, 64, 2)), options)).toBe('refused');
    expect(noAnswer.value()).toBe(1);
  }, 60_000);
});
