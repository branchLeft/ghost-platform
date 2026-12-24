import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createReaderClient } from '../src/pictures/reader-client.js';
import { BUCKET, nextFolder, startRig, type HttpResult, type Rig } from './support/gateway-rig.js';
import { solidPng } from './support/solid-png.js';
import { requireInCi } from './support/ci-guard.js';

// The real picture reader (its own program, built here the way the image builds it) and the
// real gateway, joined over unix sockets. The safety service is a stand-in on its own socket,
// answering the contract with the list this test makes. The decoder is a native library: where
// it does not load (no install here), the decoding tests are skipped. CI sets CI=true, and then
// a missing decoder fails the run instead of skipping it.

const here = dirname(fileURLToPath(import.meta.url));
const PKG = resolve(here, '..');

function sharpResolves(): boolean {
  try {
    createRequire(join(PKG, 'src', 'reader', 'x.ts'))('sharp');
    return true;
  } catch {
    return false;
  }
}

const DECODER = sharpResolves();

requireInCi(DECODER, 'the image decoder (sharp)');

describe.runIf(DECODER)(
  'the real reader and the real gateway, with a stand-in safety service',
  () => {
    let dir = '';
    let outDir = '';
    let readerProc: ChildProcess | undefined;
    let safety: Server | undefined;
    let rig: Rig | undefined;
    let readerSock = '';
    let safetySock = '';
    const listed = new Set<string>();
    let clean: Buffer;
    let flagged: Buffer;

    beforeAll(async () => {
      dir = mkdtempSync(join(tmpdir(), 'gw-whole-'));
      outDir = mkdtempSync(join(PKG, '.whole-build-'));
      execFileSync(
        process.execPath,
        [
          join(PKG, 'node_modules', 'typescript', 'bin', 'tsc'),
          '-p',
          join(PKG, 'tsconfig.build.json'),
          '--outDir',
          outDir,
        ],
        { cwd: PKG, stdio: 'pipe' }
      );
      cpSync(join(PKG, 'src', 'pictures', 'shared'), join(outDir, 'pictures', 'shared'), {
        recursive: true,
      });
      readerSock = join(dir, 'reader.sock');
      safetySock = join(dir, 'safety.sock');
      clean = solidPng(8, 8, 3);
      flagged = solidPng(8, 8, 9);
      await startSafety();
      await startReader(readerSock);
      const ask = createReaderClient({ socketPath: readerSock });
      const ac = new AbortController();
      const outcome = await ask(flagged, ac.signal);
      if (outcome.kind !== 'read') throw new Error('the real reader did not read the test picture');
      for (const p of outcome.prints) listed.add(p.hash);
    }, 120_000);

    afterAll(async () => {
      await rig?.stop();
      readerProc?.kill('SIGKILL');
      await new Promise<void>((done) => (safety ? safety.close(() => done()) : done()));
      rmSync(dir, { recursive: true, force: true });
      rmSync(outDir, { recursive: true, force: true });
    });

    function startSafety(): Promise<void> {
      safety = createServer((sock: Socket) => {
        let buffered = '';
        sock.on('data', (chunk: Buffer) => {
          buffered += chunk.toString('utf8');
          const end = buffered.indexOf('\n');
          if (end < 0) return;
          const q = JSON.parse(buffered.slice(0, end)) as {
            v: number;
            request: string;
            frames: { hash: string }[];
          };
          const hit = q.frames.some((f) => listed.has(f.hash));
          sock.end(
            `${JSON.stringify({ v: 1, request: q.request, answer: hit ? 'listed' : 'clean' })}\n`
          );
        });
      });
      return new Promise<void>((done) => safety?.listen(safetySock, () => done()));
    }

    function startReader(path: string): Promise<void> {
      readerProc = spawn(process.execPath, [join(outDir, 'reader', 'main.js')], {
        env: { PICTURE_READER_SOCKET: path },
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      return new Promise<void>((done, fail) => {
        readerProc?.stdout?.on('data', (chunk: Buffer) => {
          if (chunk.toString('utf8').includes('picture reader listening')) done();
        });
        readerProc?.on('exit', () => fail(new Error('the reader exited before it listened')));
      });
    }

    async function startGateway(): Promise<Rig> {
      return startRig({
        env: {
          STORAGE_GATEWAY_PICTURE_CHECK: 'true',
          STORAGE_GATEWAY_PICTURE_READER_SOCKET: readerSock,
          STORAGE_GATEWAY_LOCAL_ANSWER_SOCKET: safetySock,
        },
      });
    }

    async function put(r: Rig, body: Buffer): Promise<HttpResult> {
      const folder = nextFolder();
      const tenant = await r.mint(folder, 16);
      return r.s3(tenant, {
        method: 'PUT',
        path: `/${BUCKET}/${folder}/a.png`,
        headers: { 'content-type': 'image/png' },
        body,
      });
    }

    const storedPuts = (r: Rig): number => r.upstream.seen.filter((s) => s.method === 'PUT').length;

    it('stores a clean picture', async () => {
      rig = await startGateway();
      expect((await put(rig, clean)).status).toBe(200);
      expect(storedPuts(rig)).toBe(1);
    });

    it('refuses a listed picture as not-taken, with no log line that tells of the match', async () => {
      rig = await startGateway();
      const before = rig.lines.length;
      expect((await put(rig, flagged)).status).toBe(415);
      expect(storedPuts(rig)).toBe(0);
      const counts = rig.gateway.pictureChecks;
      // A match moves one counter, as any other picture the gateway does not take does.
      expect(counts?.refusals.snapshot()).toEqual({
        'service-error': 0,
        'queue-full': 0,
        unreadable: 0,
        'too-large': 0,
        'too-many': 0,
        'not-taken': 1,
      });
      expect(counts?.noAnswer.value()).toBe(0);
      expect(counts?.readerNoAnswer.value()).toBe(0);
      expect(rig.lines.slice(before).filter((l) => /picture|listed|refus/i.test(l))).toEqual([]);
    });

    it('refuses a file of two pictures when the second is listed', async () => {
      rig = await startGateway();
      expect((await put(rig, Buffer.concat([clean, flagged]))).status).toBe(415);
      expect(storedPuts(rig)).toBe(0);
      expect(rig.gateway.pictureChecks?.refusals.snapshot()['not-taken']).toBe(1);
      expect(rig.gateway.pictureChecks?.noAnswer.value()).toBe(0);
    });

    it('refuses when the reader is stopped, and counts one reader no-answer', async () => {
      rig = await startGateway();
      readerProc?.kill('SIGKILL');
      await new Promise((done) => setTimeout(done, 100));
      expect((await put(rig, clean)).status).toBe(415);
      expect(storedPuts(rig)).toBe(0);
      expect(rig.gateway.pictureChecks?.readerNoAnswer.value()).toBe(1);
    });
  }
);
