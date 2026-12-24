/**
 * A small pool of fingerprint children (fingerprint-child.ts). The gateway
 * hands a picture's bytes to an idle child and gets back one print per frame,
 * or one reason it has none. Every failure is a refusal by the caller:
 * a timeout, a crash, a child that is missing, a full queue, a child over its
 * memory limit, an answer that does not parse. Nothing here means "no
 * fingerprint, go on".
 */
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Print, FingerprintOutcome, FingerprintFailure } from './prints.js';

export interface PoolOptions {
  /** Children run at once. Default 2. */
  readonly size?: number;
  /** Pictures that may wait for a child. Beyond it a picture is refused as queue-full. Default 8. */
  readonly queueLimit?: number;
  /** Wall-clock time one picture may take. Default 15 s. */
  readonly timeoutMs?: number;
  /** Resident memory one child may reach. Default 512 MiB. */
  readonly memoryLimitBytes?: number;
  /** Pictures a child answers before it is ended and replaced. Default 50. */
  readonly maxPicturesPerChild?: number;
  /** The file the child runs: dist/pictures/fingerprint-child.js in the image. */
  readonly childEntry?: string;
  /** Node flags for the child, before its entry. Default: the lock (see the README). */
  readonly childExecArgv?: readonly string[];
  /** Arguments after the entry (test fixtures only). */
  readonly childArgs?: readonly string[];
  /** Polls a child's resident memory, in ms. Default 50. */
  readonly memoryPollMs?: number;
}

const DEFAULTS = {
  size: 2,
  queueLimit: 8,
  timeoutMs: 15_000,
  memoryLimitBytes: 512 * 1024 * 1024,
  maxPicturesPerChild: 50,
  memoryPollMs: 50,
} as const;

/** Most pictures the pool holds at once: the children's and the waiting line's places. */
export const POOL_HOLD_LIMIT = DEFAULTS.size + DEFAULTS.queueLimit;

const HERE = dirname(fileURLToPath(import.meta.url));
const HASH = /^[A-Za-z0-9+/]{43}=$/;
const FRAME_LIMIT_BYTES = 64 * 1024 * 1024;

/** The lock the production child starts under. The root is the gateway's own package directory. */
export function lockedExecArgv(packageRoot: string): readonly string[] {
  return [
    '--permission',
    `--allow-fs-read=${packageRoot}/*`,
    '--allow-addons',
    '--max-old-space-size=256',
  ];
}

export function defaultChildEntry(): string {
  return join(HERE, 'fingerprint-child.js');
}

interface Job {
  readonly bytes: Buffer;
  readonly resolve: (outcome: FingerprintOutcome) => void;
}

interface Slot {
  child: ChildProcess | undefined;
  busy: boolean;
  served: number;
  buffer: string;
  current:
    { job: Job; child: ChildProcess; timer: NodeJS.Timeout; memory: NodeJS.Timeout } | undefined;
}

export interface FingerprintPool {
  fingerprint(bytes: Buffer): Promise<FingerprintOutcome>;
  close(): void;
}

export function createFingerprintPool(options: PoolOptions = {}): FingerprintPool {
  const size = options.size ?? DEFAULTS.size;
  const queueLimit = options.queueLimit ?? DEFAULTS.queueLimit;
  const timeoutMs = options.timeoutMs ?? DEFAULTS.timeoutMs;
  const memoryLimit = options.memoryLimitBytes ?? DEFAULTS.memoryLimitBytes;
  const maxServed = options.maxPicturesPerChild ?? DEFAULTS.maxPicturesPerChild;
  const memoryPoll = options.memoryPollMs ?? DEFAULTS.memoryPollMs;
  const entry = options.childEntry ?? defaultChildEntry();
  const execArgv = options.childExecArgv ?? lockedExecArgv(resolve(HERE, '..', '..'));
  const childArgs = options.childArgs ?? [];
  const slots: Slot[] = Array.from({ length: size }, () => ({
    child: undefined,
    busy: false,
    served: 0,
    buffer: '',
    current: undefined,
  }));
  const queue: Job[] = [];
  let closed = false;

  const fail = (job: Job, reason: FingerprintFailure): void => job.resolve({ ok: false, reason });

  function endChild(slot: Slot): void {
    const child = slot.child;
    slot.child = undefined;
    slot.served = 0;
    slot.buffer = '';
    if (child !== undefined && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
  }

  function spawnChild(slot: Slot): ChildProcess | undefined {
    try {
      const child = spawn(process.execPath, [...execArgv, entry, ...childArgs], {
        env: {},
        cwd: dirname(entry),
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      child.on('error', () => undefined);
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (text: string) => onData(slot, child, text));
      child.stdin?.on('error', () => undefined);
      child.on('exit', () => {
        if (slot.child === child) slot.child = undefined;
        if (slot.current?.child === child) finishCurrent(slot, 'crashed');
      });
      return child;
    } catch {
      return undefined;
    }
  }

  function finishCurrent(
    slot: Slot,
    reason: FingerprintFailure | undefined,
    value?: FingerprintOutcome
  ): void {
    const current = slot.current;
    if (current === undefined) return;
    slot.current = undefined;
    clearTimeout(current.timer);
    clearInterval(current.memory);
    slot.busy = false;
    if (reason !== undefined) {
      fail(current.job, reason);
    } else if (value !== undefined) {
      current.job.resolve(value);
    }
    dispatch();
  }

  function onData(slot: Slot, child: ChildProcess, text: string): void {
    if (slot.child !== child || slot.current === undefined) return;
    slot.buffer += text;
    const newline = slot.buffer.indexOf('\n');
    if (newline < 0) return;
    const line = slot.buffer.slice(0, newline);
    slot.buffer = '';
    const answer = parseAnswer(line);
    if (answer === undefined) {
      endChild(slot);
      finishCurrent(slot, 'bad-answer');
      return;
    }
    slot.served += 1;
    const childPid = child.pid;
    if (slot.served >= maxServed) endChild(slot);
    if (!answer.ok && answer.reason === 'decoder-unavailable') {
      // The child cannot load its decoder: no child can serve, so this is a service fault, not a bad picture.
      finishCurrent(slot, 'no-child');
      return;
    }
    if (!answer.ok) {
      finishCurrent(slot, undefined, {
        ok: false,
        reason: 'refused-by-child',
        detail: answer.reason,
      });
      return;
    }
    finishCurrent(slot, undefined, { ok: true, prints: answer.prints, childPid });
  }

  function run(slot: Slot, job: Job): void {
    slot.busy = true;
    if (slot.child === undefined) slot.child = spawnChild(slot);
    const child = slot.child;
    const stdin = child?.stdin;
    if (child === undefined || stdin === undefined || stdin === null || stdin.destroyed) {
      slot.child = undefined;
      slot.busy = false;
      fail(job, 'no-child');
      dispatch();
      return;
    }
    const timer = setTimeout(() => {
      endChild(slot);
      finishCurrent(slot, 'timeout');
    }, timeoutMs);
    let reading = false;
    const memory = setInterval(() => {
      if (reading || slot.child !== child || child.pid === undefined) return;
      reading = true;
      execFile('ps', ['-o', 'rss=', '-p', String(child.pid)], (error, stdout) => {
        reading = false;
        if (error || slot.child !== child || slot.current?.job !== job) return;
        const kib = Number.parseInt(stdout.trim(), 10);
        if (Number.isFinite(kib) && kib * 1024 > memoryLimit) {
          endChild(slot);
          finishCurrent(slot, 'memory');
        }
      });
    }, memoryPoll);
    slot.current = { job, child, timer, memory };
    const header = Buffer.alloc(4);
    header.writeUInt32BE(job.bytes.length, 0);
    stdin.write(header);
    stdin.write(job.bytes);
  }

  function dispatch(): void {
    for (const slot of slots) {
      if (queue.length === 0) return;
      if (!slot.busy) {
        const job = queue.shift();
        if (job !== undefined) run(slot, job);
      }
    }
  }

  return {
    fingerprint(bytes: Buffer): Promise<FingerprintOutcome> {
      return new Promise((resolve) => {
        const job: Job = { bytes, resolve };
        if (closed) return fail(job, 'closed');
        if (bytes.length === 0) return fail(job, 'empty');
        if (bytes.length > FRAME_LIMIT_BYTES) return fail(job, 'too-large');
        if (queue.length >= queueLimit && slots.every((s) => s.busy))
          return fail(job, 'queue-full');
        queue.push(job);
        dispatch();
      });
    },
    close(): void {
      closed = true;
      for (const job of queue.splice(0)) fail(job, 'closed');
      for (const slot of slots) {
        if (slot.current !== undefined) finishCurrent(slot, 'closed');
        endChild(slot);
      }
    },
  };
}

type ParsedAnswer = { ok: true; prints: Print[] } | { ok: false; reason: string };

/** An answer as the child writes it, or undefined when it is not one the pool can trust. */
function parseAnswer(line: string): ParsedAnswer | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (record.ok === false && typeof record.reason === 'string') {
    return { ok: false, reason: record.reason };
  }
  if (record.ok !== true || !Array.isArray(record.frames) || record.frames.length === 0) {
    return undefined;
  }
  const prints: Print[] = [];
  for (const frame of record.frames as unknown[]) {
    if (typeof frame !== 'object' || frame === null) return undefined;
    const { hash, quality } = frame as Record<string, unknown>;
    if (typeof hash !== 'string' || !HASH.test(hash)) return undefined;
    if (typeof quality !== 'number' || !Number.isFinite(quality)) return undefined;
    prints.push({ hash, quality });
  }
  return { ok: true, prints };
}
