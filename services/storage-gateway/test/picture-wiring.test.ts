import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  kindOfFingerprintFailure,
  createRefusalCounters,
  REFUSAL_KINDS,
} from '../src/pictures/refusals.js';
import type { FingerprintFailure } from '../src/pictures/prints.js';
import { askSafetyService, createNoAnswerCounter } from '../src/pictures/ask.js';
import * as bytes from './support/picture-bytes.js';
import { BUCKET, nextFolder, startRig, type Rig } from './support/gateway-rig.js';

// The whole picture path with the safety service on the other end of a socket:
// upload -> judged from its bytes -> fingerprint -> ask -> store or refuse.
// A fake service here speaks the contract (version 1, one line each way).

type Mode = 'clean' | 'listed' | 'cannot-answer' | 'garbage' | 'hang';

interface FakeService {
  readonly path: string;
  connections: number;
  mode: Mode;
  close(): Promise<void>;
}

const CLEAN_PRINT = 'LEsRNAAAggBVSyxLETSCABE0LEsRNFVLETQsS14BETQ=';
const CHECKED = {
  fingerprint: async () => ({ ok: true as const, prints: [{ hash: CLEAN_PRINT, quality: 1 }] }),
};

let dir: string | undefined;
let rig: Rig | undefined;
let service: FakeService | undefined;
afterEach(async () => {
  await rig?.stop();
  rig = undefined;
  await service?.close();
  service = undefined;
  if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

async function startService(mode: Mode): Promise<FakeService> {
  dir = await mkdtemp(join(tmpdir(), 'pw-'));
  const path = join(dir, 's.sock');
  const sockets = new Set<Socket>();
  const fake: FakeService = {
    path,
    connections: 0,
    mode,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
  const server: Server = createServer((socket) => {
    fake.connections += 1;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let text = '';
    socket.on('data', (chunk: Buffer) => {
      text += chunk.toString('utf8');
      if (!text.includes('\n')) return;
      const question = JSON.parse(text.slice(0, text.indexOf('\n'))) as { request: string };
      if (fake.mode === 'hang') return;
      if (fake.mode === 'garbage') return void socket.end('not an answer\n');
      if (fake.mode === 'cannot-answer') {
        return void socket.end(
          `${JSON.stringify({ v: 1, request: question.request, answer: 'cannot-answer', reason: 'deadline' })}\n`
        );
      }
      socket.end(`${JSON.stringify({ v: 1, request: question.request, answer: fake.mode })}\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(path, () => resolve()));
  service = fake;
  return fake;
}

async function put(r: Rig, name: string, body: Buffer, contentType: string): Promise<number> {
  const folder = nextFolder();
  const tenant = await r.mint(folder, 16);
  const result = await r.s3(tenant, {
    method: 'PUT',
    path: `/${BUCKET}/${folder}/${name}`,
    headers: { 'content-type': contentType },
    body,
  });
  return result.status;
}

const storedPuts = (r: Rig): number => r.upstream.seen.filter((s) => s.method === 'PUT').length;

describe('the switch off: the request path is unchanged and no safety service is asked', () => {
  it('stores a picture the service would list, and never connects to the socket', async () => {
    const svc = await startService('listed');
    rig = await startRig({
      env: { STORAGE_GATEWAY_LOCAL_ANSWER_SOCKET: svc.path },
      fingerprint: CHECKED.fingerprint,
    });
    expect(await put(rig, 'a.png', bytes.png(), 'image/png')).toBe(200);
    expect(storedPuts(rig)).toBe(1);
    expect(svc.connections).toBe(0);
    expect(rig.gateway.pictureChecks).toBeUndefined();
  });
});

describe('the switch on: the safety service decides', () => {
  const ON = { STORAGE_GATEWAY_PICTURE_CHECK: 'true' };

  it('stores a picture the service calls clean, after one question', async () => {
    const svc = await startService('clean');
    rig = await startRig({
      env: { ...ON, STORAGE_GATEWAY_LOCAL_ANSWER_SOCKET: svc.path },
      fingerprint: CHECKED.fingerprint,
    });
    expect(await put(rig, 'a.png', bytes.png(), 'image/png')).toBe(200);
    expect(storedPuts(rig)).toBe(1);
    expect(svc.connections).toBe(1);
    expect(rig.gateway.pictureChecks?.refusals.snapshot()).toEqual(zeros());
  });

  it.each([
    ['listed', 'listed', 'none'],
    ['cannot-answer', 'cannot-answer', 'cannot-answer'],
    ['garbage', 'garbage', 'service-error'],
    ['hang (time-out)', 'hang', 'timeout'],
  ] as const)(
    'refuses when the service says %s, stores nothing, counts %s (none: no metric)',
    async (_n, mode, kind) => {
      const svc = await startService(mode);
      rig = await startRig({
        env: {
          ...ON,
          STORAGE_GATEWAY_LOCAL_ANSWER_SOCKET: svc.path,
          STORAGE_GATEWAY_LOCAL_ANSWER_TIMEOUT_MS: '200',
        },
        fingerprint: CHECKED.fingerprint,
      });
      expect(await put(rig, 'a.png', bytes.png(), 'image/png')).toBe(415);
      expect(storedPuts(rig)).toBe(0);
      if (kind === 'none') expect(rig.gateway.pictureChecks?.refusals.snapshot()).toEqual(zeros());
      else expect(rig.gateway.pictureChecks?.refusals.value(kind)).toBe(1);
      expect(await rig.spoolFiles()).toEqual([]);
    }
  );

  it('refuses when no service is listening, and counts a service error', async () => {
    rig = await startRig({
      env: { ...ON, STORAGE_GATEWAY_LOCAL_ANSWER_SOCKET: '/nonexistent-safety-socket/a.sock' },
      fingerprint: CHECKED.fingerprint,
    });
    expect(await put(rig, 'a.png', bytes.png(), 'image/png')).toBe(415);
    expect(storedPuts(rig)).toBe(0);
    expect(rig.gateway.pictureChecks?.refusals.value('service-error')).toBe(1);
    expect(rig.gateway.pictureChecks?.noAnswer.value()).toBe(1);
  });

  it('counts an unreadable picture in its kind, and changes no metric for a listed one', async () => {
    const svc = await startService('listed');
    rig = await startRig({
      env: { ...ON, STORAGE_GATEWAY_LOCAL_ANSWER_SOCKET: svc.path },
      fingerprint: CHECKED.fingerprint,
    });
    const truncated = bytes.jpeg().subarray(0, bytes.jpeg().length - 2);
    expect(await put(rig, 'a.jpg', truncated, 'image/jpeg')).toBe(415);
    expect(rig.gateway.pictureChecks?.refusals.value('unreadable')).toBe(1);
    expect(await put(rig, 'b.png', bytes.png(), 'image/png')).toBe(415);
    expect(rig.gateway.pictureChecks?.refusals.snapshot()).toEqual({ ...zeros(), unreadable: 1 });
    expect(rig.gateway.pictureChecks?.noAnswer.value()).toBe(0);
    expect(storedPuts(rig)).toBe(0);
  });

  it('refuses a picture whose fingerprint failed, counting the failure kind', async () => {
    const svc = await startService('clean');
    rig = await startRig({
      env: { ...ON, STORAGE_GATEWAY_LOCAL_ANSWER_SOCKET: svc.path },
      fingerprint: async () => ({ ok: false as const, reason: 'queue-full' as const }),
    });
    expect(await put(rig, 'a.png', bytes.png(), 'image/png')).toBe(415);
    expect(rig.gateway.pictureChecks?.refusals.value('queue-full')).toBe(1);
    expect(svc.connections).toBe(0);
    expect(storedPuts(rig)).toBe(0);
  });
});

describe('a match changes no metric', () => {
  it('leaves every counter where it was when the answer is listed', async () => {
    const svc = await startService('listed');
    const counts = createRefusalCounters();
    const noAnswer = createNoAnswerCounter();
    const ask = askSafetyService({
      socketPath: svc.path,
      timeoutMs: 2000,
      counter: noAnswer,
      counts,
      log: { service(): void {} },
    });
    const before = { counts: counts.snapshot(), noAnswer: noAnswer.value() };
    expect(await ask([{ hash: CLEAN_PRINT, quality: 1 }])).toBe('refused');
    expect({ counts: counts.snapshot(), noAnswer: noAnswer.value() }).toEqual(before);
    expect(svc.connections).toBe(1);
  });
});

describe('the failure kinds each have one counter', () => {
  it.each([
    ['empty', 'unreadable'],
    ['too-large', 'unreadable'],
    ['refused-by-child', 'unreadable'],
    ['bad-answer', 'service-error'],
    ['no-child', 'service-error'],
    ['closed', 'service-error'],
    ['queue-full', 'queue-full'],
    ['timeout', 'timeout'],
    ['crashed', 'crashed'],
    ['memory', 'memory'],
  ] as const)('maps %s to %s', (reason, kind) => {
    expect(kindOfFingerprintFailure(reason as FingerprintFailure)).toBe(kind);
  });

  it('counts each kind separately and starts at zero', () => {
    const counts = createRefusalCounters();
    counts.count('crashed');
    counts.count('crashed');
    expect(counts.snapshot()).toEqual({ ...zeros(), crashed: 2 });
    expect(Object.keys(counts.snapshot()).sort()).toEqual([...REFUSAL_KINDS].sort());
  });
});

function zeros(): Record<(typeof REFUSAL_KINDS)[number], number> {
  return Object.fromEntries(REFUSAL_KINDS.map((k) => [k, 0])) as Record<
    (typeof REFUSAL_KINDS)[number],
    number
  >;
}

describe('the memory bound: pictures held for judgement at once', () => {
  it('refuses a picture as queue-full, before it is fingerprinted, once the gate is full', async () => {
    const { judgePrints, createReadGate } = await import('../src/pictures/judge-prints.js');
    const gate = createReadGate(1);
    expect(gate.enter()).toBe(true);
    const counts = createRefusalCounters();
    let fingerprinted = 0;
    const fingerprint = async () => {
      fingerprinted += 1;
      return { ok: true as const, prints: [{ hash: CLEAN_PRINT, quality: 1 }] };
    };
    const body = bytes.png();
    const source = {
      size: body.length,
      read: async (o: number, l: number) => body.subarray(o, o + l),
    };
    expect(await judgePrints(source, fingerprint, async () => 'clean', counts, gate)).toBe(
      'refused'
    );
    expect(counts.value('queue-full')).toBe(1);
    expect(fingerprinted).toBe(0);
    gate.leave();
    expect(await judgePrints(source, fingerprint, async () => 'clean', counts, gate)).toBe('clean');
    expect(fingerprinted).toBe(1);
  });
});
