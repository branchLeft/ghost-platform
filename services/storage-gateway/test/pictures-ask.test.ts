import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigError, ENV, loadConfig } from '../src/config.js';
import {
  askSafetyService,
  createNoAnswerCounter,
  NO_ANSWER_METRIC,
  type FramePrint,
  type NoAnswerCounter,
} from '../src/pictures/ask.js';
import type { ServiceLogEntry } from '../src/logging.js';

// The asking half of the picture check: the gateway asks the safety service on
// this server over its Unix socket. Each case runs against a stub service on a
// real socket, speaking the contract in content-safety's src/local-answer.md.

const HASH_A = Buffer.alloc(32, 1).toString('base64');
const HASH_B = Buffer.alloc(32, 2).toString('base64');
const FRAME_A: FramePrint = { hash: HASH_A, quality: 80 };
const FRAME_B: FramePrint = { hash: HASH_B, quality: 20 };

type Behave = (question: Question, socket: Socket) => void;
interface Question {
  readonly raw: string;
  readonly request: string;
}

interface Stub {
  readonly path: string;
  readonly questions: string[];
  close(): Promise<void>;
}

let dir: string;
let servers: Server[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ask-'));
});

afterEach(async () => {
  for (const server of servers) server.close();
  servers = [];
  await rm(dir, { recursive: true, force: true });
});

/** A stub service on its own socket. `behave` decides the answer, if any. */
async function stub(behave: Behave): Promise<Stub> {
  const path = join(dir, `answer-${servers.length}.sock`);
  const questions: string[] = [];
  const server = createServer((socket) => {
    socket.on('error', () => undefined);
    let buffered = '';
    socket.on('data', (chunk) => {
      buffered += chunk.toString('utf8');
      const newline = buffered.indexOf('\n');
      if (newline === -1) return;
      const raw = buffered.slice(0, newline);
      questions.push(raw);
      behave({ raw, request: (JSON.parse(raw) as { request: string }).request }, socket);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(path, () => resolve()));
  return {
    path,
    questions,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const answerWith = (body: Record<string, unknown>) => (q: Question, socket: Socket) =>
  socket.end(`${JSON.stringify({ v: 1, request: q.request, ...body })}\n`);

interface Run {
  readonly counter: NoAnswerCounter;
  readonly logged: ServiceLogEntry[];
  ask(prints: readonly FramePrint[]): Promise<'clean' | 'refused'>;
}

function runner(socketPath: string, timeoutMs = 1000): Run {
  const counter = createNoAnswerCounter();
  const logged: ServiceLogEntry[] = [];
  const check = askSafetyService({
    socketPath,
    timeoutMs,
    counter,
    log: { service: (entry) => logged.push(entry) },
  });
  return { counter, logged, ask: (prints) => check(prints) };
}

describe('asking the safety service: answers', () => {
  it('sends the question exactly as the contract writes it and is clean when every frame is', async () => {
    const service = await stub(answerWith({ answer: 'clean' }));
    const run = runner(service.path);
    expect(await run.ask([FRAME_A, FRAME_B])).toBe('clean');
    expect(service.questions).toHaveLength(1);
    const sent = JSON.parse(service.questions[0] ?? '') as Record<string, unknown>;
    expect(Object.keys(sent).sort()).toEqual(['frames', 'request', 'v']);
    expect(sent.v).toBe(1);
    expect(sent.request).toMatch(/^[A-Za-z0-9._-]{1,64}$/);
    expect(sent.frames).toEqual([
      { hash: HASH_A, quality: 80 },
      { hash: HASH_B, quality: 20 },
    ]);
    expect(run.counter.value()).toBe(0);
  });

  it('refuses a listed picture, and does not count it as no answer', async () => {
    const service = await stub(answerWith({ answer: 'listed' }));
    const run = runner(service.path);
    expect(await run.ask([FRAME_A])).toBe('refused');
    expect(run.counter.value()).toBe(0);
  });

  it.each(['unavailable', 'deadline', 'refused', 'busy', 'audit-unavailable', 'context-rejected'])(
    'refuses a cannot-answer with reason %s, without counting it as no answer',
    async (reason) => {
      const service = await stub(answerWith({ answer: 'cannot-answer', reason }));
      const run = runner(service.path);
      expect(await run.ask([FRAME_A])).toBe('refused');
      expect(run.counter.value()).toBe(0);
    }
  );

  it('accepts a busy answer that leaves out the request, as the contract allows, and refuses it', async () => {
    const service = await stub((_q, socket) =>
      socket.end('{"v":1,"answer":"cannot-answer","reason":"busy"}\n')
    );
    const run = runner(service.path);
    expect(await run.ask([FRAME_A])).toBe('refused');
    expect(run.counter.value()).toBe(0);
  });
});

describe('asking the safety service: no answer is refused and counted', () => {
  it('refuses with no socket file, and counts it', async () => {
    const run = runner(join(dir, 'missing.sock'));
    expect(await run.ask([FRAME_A])).toBe('refused');
    expect(run.counter.value()).toBe(1);
  });

  it('refuses when the path holds a file that is not a listening socket', async () => {
    const path = join(dir, 'plain-file.sock');
    await writeFile(path, 'not a socket');
    const run = runner(path);
    expect(await run.ask([FRAME_A])).toBe('refused');
    expect(run.counter.value()).toBe(1);
  });

  it('refuses a connection cut before the answer, and counts it', async () => {
    const service = await stub((_q, socket) => socket.destroy());
    const run = runner(service.path);
    expect(await run.ask([FRAME_A])).toBe('refused');
    expect(run.counter.value()).toBe(1);
  });

  it('refuses a slow answer at the time limit, and counts it', async () => {
    const service = await stub(() => undefined);
    const run = runner(service.path, 200);
    const started = Date.now();
    expect(await run.ask([FRAME_A])).toBe('refused');
    expect(Date.now() - started).toBeLessThan(2000);
    expect(run.counter.value()).toBe(1);
  });

  it('refuses an answer that is not JSON, and counts it', async () => {
    const service = await stub((_q, socket) => socket.end('clean\n'));
    const run = runner(service.path);
    expect(await run.ask([FRAME_A])).toBe('refused');
    expect(run.counter.value()).toBe(1);
  });

  it('refuses an answer with no newline before the service closes, and counts it', async () => {
    const service = await stub((q, socket) =>
      socket.end(`{"v":1,"request":"${q.request}","answer":"clean"}`)
    );
    const run = runner(service.path);
    expect(await run.ask([FRAME_A])).toBe('refused');
    expect(run.counter.value()).toBe(1);
  });

  it('refuses an answer too large to be one, and counts it', async () => {
    const service = await stub((q, socket) =>
      socket.end(`{"v":1,"request":"${q.request}","answer":"clean","pad":"${'x'.repeat(4000)}"}\n`)
    );
    const run = runner(service.path);
    expect(await run.ask([FRAME_A])).toBe('refused');
    expect(run.counter.value()).toBe(1);
  });

  it('refuses an answer to another question, and counts it', async () => {
    const service = await stub((_q, socket) =>
      socket.end('{"v":1,"request":"someone-else","answer":"clean"}\n')
    );
    const run = runner(service.path);
    expect(await run.ask([FRAME_A])).toBe('refused');
    expect(run.counter.value()).toBe(1);
  });

  it.each([
    ['an unknown answer', { answer: 'maybe' }],
    ['an unknown key', { answer: 'clean', extra: 1 }],
    ['a reason on clean', { answer: 'clean', reason: 'busy' }],
    ['an unknown reason', { answer: 'cannot-answer', reason: 'whatever' }],
    ['a wrong version', { v: 2, answer: 'clean' }],
  ])('refuses a malformed answer (%s) and counts it', async (_name, body) => {
    const service = await stub((q, socket) =>
      socket.end(`${JSON.stringify({ v: 1, request: q.request, ...body })}\n`)
    );
    const run = runner(service.path);
    expect(await run.ask([FRAME_A])).toBe('refused');
    expect(run.counter.value()).toBe(1);
  });

  it('refuses a clean answer that leaves out the request number', async () => {
    const service = await stub((_q, socket) => socket.end('{"v":1,"answer":"clean"}\n'));
    const run = runner(service.path);
    expect(await run.ask([FRAME_A])).toBe('refused');
    expect(run.counter.value()).toBe(1);
  });
});

describe('asking the safety service: no retry, no cache, no leak', () => {
  it('asks once per picture and never retries a cut connection', async () => {
    const service = await stub((_q, socket) => socket.destroy());
    const run = runner(service.path);
    await run.ask([FRAME_A]);
    expect(service.questions).toHaveLength(1);
  });

  it('asks again for a picture it has already asked about, with no cache', async () => {
    const service = await stub(answerWith({ answer: 'clean' }));
    const run = runner(service.path);
    expect(await run.ask([FRAME_A])).toBe('clean');
    expect(await run.ask([FRAME_A])).toBe('clean');
    expect(service.questions).toHaveLength(2);
  });

  it('never lets a listed answer be turned into clean by asking again', async () => {
    const service = await stub(answerWith({ answer: 'listed' }));
    const run = runner(service.path);
    expect(await run.ask([FRAME_A])).toBe('refused');
    expect(await run.ask([FRAME_A])).toBe('refused');
  });

  it('gives a listed picture and a no-answer picture the same verdict and the same log line', async () => {
    const listed = await stub(answerWith({ answer: 'listed' }));
    const cut = await stub((_q, socket) => socket.destroy());
    const listedRun = runner(listed.path);
    const cutRun = runner(cut.path);
    expect(await listedRun.ask([FRAME_A])).toBe(await cutRun.ask([FRAME_A]));
    expect(listedRun.logged).toEqual(cutRun.logged);
    expect(listedRun.logged).toEqual([{ event: 'service', message: 'picture safety check ran' }]);
    expect(listedRun.counter.value()).toBe(0);
    expect(cutRun.counter.value()).toBe(1);
  });

  it('logs no hash, request number or reason', async () => {
    const service = await stub(answerWith({ answer: 'listed' }));
    const run = runner(service.path);
    await run.ask([FRAME_A]);
    expect(JSON.stringify(run.logged)).not.toContain(HASH_A);
    expect(JSON.stringify(run.logged)).not.toMatch(/request|listed|clean|reason/);
  });

  it('names its counter without any picture detail', () => {
    expect(NO_ANSWER_METRIC).toBe('picture_safety_no_answer_total');
  });
});

describe('asking the safety service: questions not sent', () => {
  it.each([
    ['no frames', []],
    ['too many frames', Array.from({ length: 33 }, () => FRAME_A)],
    ['a hash that is not base64 of 32 bytes', [{ hash: 'short', quality: 50 }]],
    ['a non-canonical hash', [{ hash: `${HASH_A.slice(0, 42)}B=`, quality: 50 }]],
    ['quality above 100', [{ hash: HASH_A, quality: 101 }]],
    ['a fractional quality', [{ hash: HASH_A, quality: 50.5 }]],
  ])('refuses %s without sending a question', async (_name, prints) => {
    const service = await stub(answerWith({ answer: 'clean' }));
    const run = runner(service.path);
    expect(await run.ask(prints as FramePrint[])).toBe('refused');
    expect(service.questions).toHaveLength(0);
    expect(run.counter.value()).toBe(0);
  });
});

describe('the picture check refuses to start without a socket', () => {
  const GOOD: Record<string, string> = {
    [ENV.region]: 'nbg1',
    [ENV.upstreamEndpoint]: 'https://storage.example.invalid',
    [ENV.upstreamKeyIdFile]: '/run/secrets/key-id',
    [ENV.upstreamSecretFile]: '/run/secrets/secret',
    [ENV.storePath]: '/var/lib/gw/credentials.sqlite',
    [ENV.storeAnchorPath]: '/var/lib/gw-anchor/generation',
    [ENV.spoolDir]: '/var/lib/gw/spool',
  };

  it('refuses when the picture check is on and no socket path is set', () => {
    expect(() => loadConfig({ ...GOOD, [ENV.pictureCheck]: 'true' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...GOOD, [ENV.pictureCheck]: 'true' })).toThrow(
      ENV.localAnswerSocket
    );
  });

  it('starts with the socket path set, and reads the default time limit', () => {
    const config = loadConfig({
      ...GOOD,
      [ENV.pictureCheck]: 'true',
      [ENV.localAnswerSocket]: '/run/gw/answer.sock',
    });
    expect(config.localAnswer).toEqual({ socketPath: '/run/gw/answer.sock', timeoutMs: 2000 });
  });

  it('refuses a socket path that is not absolute', () => {
    expect(() =>
      loadConfig({ ...GOOD, [ENV.pictureCheck]: 'true', [ENV.localAnswerSocket]: 'answer.sock' })
    ).toThrow(ConfigError);
  });

  it('leaves the socket unset when the picture check is off', () => {
    expect(loadConfig(GOOD).localAnswer).toBeUndefined();
  });
});
