import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { askSafetyService, createNoAnswerCounter } from '../src/pictures/ask.js';
import { createFingerprintPool } from '../src/pictures/fingerprint-pool.js';
import type { Print } from '../src/pictures/prints.js';
import { createRefusalCounters } from '../src/pictures/refusals.js';
import * as bytes from './support/picture-bytes.js';

// The real safety service, from its container image, with harmless pictures and
// a made-up list. Runs only in CI, where STORAGE_GATEWAY_REAL_SAFETY_IMAGE holds
// the image's digest-qualified reference. Everything else here is made up:
// the lookup service is a fake on loopback, and the two users and the signing
// key are random files in a temporary directory.

const IMAGE = process.env.STORAGE_GATEWAY_REAL_SAFETY_IMAGE;
const CONTAINER = `gw-real-safety-${process.pid}`;
const LOG = { service(): void {} };

const describeReal = IMAGE === undefined ? describe.skip : describe;

describeReal('the real safety service answers the gateway over its socket', () => {
  let dir = '';
  let lookup: Server;
  let lookupPort = 0;
  let container: ChildProcess | undefined;
  let socketPath = '';
  const listed = new Set<string>();

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'gw-real-'));
    await chmod(dir, 0o777);
    await mkdir(join(dir, 'audit'), { mode: 0o777 });
    await chmod(join(dir, 'audit'), 0o777);
    socketPath = join(dir, 'answer.sock');

    // The made-up list: a lookup that answers 'test' (a control match) for the hashes listed, and no-known-match for all else.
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
    for (let i = 0; i < 300 && !existsSync(socketPath); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    expect(existsSync(socketPath)).toBe(true);
  }, 90_000);

  afterAll(async () => {
    spawnSync('docker', ['stop', CONTAINER], { stdio: 'ignore' });
    container?.kill();
    await new Promise<void>((resolve) => lookup?.close(() => resolve()) ?? resolve());
    if (dir !== '') await rm(dir, { recursive: true, force: true });
  });

  // Fingerprints a harmless picture with the gateway's own pool (the locked child).
  async function printsOf(picture: Buffer): Promise<Print[]> {
    const pool = createFingerprintPool();
    try {
      const outcome = await pool.fingerprint(picture);
      if (!outcome.ok) throw new Error(`fingerprint failed: ${outcome.reason}`);
      return [...outcome.prints];
    } finally {
      pool.close();
    }
  }

  it('refuses a listed picture, answers a clean one, and changes no metric for the match', async () => {
    const listedPrints = await printsOf(bytes.png());
    const cleanPrints = await printsOf(bytes.jpeg());
    for (const print of listedPrints) listed.add(print.hash);
    const counts = createRefusalCounters();
    const noAnswer = createNoAnswerCounter();
    const ask = askSafetyService({
      socketPath,
      timeoutMs: 5000,
      counter: noAnswer,
      counts,
      log: LOG,
    });

    expect(await ask(listedPrints)).toBe('refused');
    expect(await ask(cleanPrints)).toBe('clean');
    expect(Object.values(counts.snapshot()).every((n) => n === 0)).toBe(true);
    expect(noAnswer.value()).toBe(0);
  });

  it('refuses every picture once the service is stopped, as no answer', async () => {
    spawnSync('docker', ['stop', CONTAINER], { stdio: 'ignore' });
    const counts = createRefusalCounters();
    const noAnswer = createNoAnswerCounter();
    const ask = askSafetyService({
      socketPath,
      timeoutMs: 2000,
      counter: noAnswer,
      counts,
      log: LOG,
    });
    expect(await ask(await printsOf(bytes.jpeg()))).toBe('refused');
    expect(noAnswer.value()).toBe(1);
    expect(counts.value('service-error') + counts.value('timeout')).toBe(1);
  }, 30_000);
});
