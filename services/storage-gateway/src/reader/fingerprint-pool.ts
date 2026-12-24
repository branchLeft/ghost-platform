/**
 * Runs fingerprint children (fingerprint-child.ts), one child for each file, and
 * never reuses one. A file gets its answer or a refusal; nothing here means "no
 * fingerprint, go on".
 *
 * Places: `size` files are read at once and `queueLimit` wait behind them. A file
 * that finds no place is answered `queue-full`, which the reader answers as busy.
 * A child that exits, crashes, hangs past `timeoutMs`, or answers something that
 * is not the protocol gives its file a refusal and no other file one.
 *
 * Memory is not measured here. It is held by the container the reader runs in: a
 * child that grows past the container's limit is killed by the kernel and reports
 * as `crashed`. The lock below (`lockedExecArgv`) is a second fence, not the first.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Print } from '../pictures/prints.js';

/** Why the pool could not give a file its prints. Each is a file's refusal or a no-answer, decided by the caller (server.ts). */
export type FingerprintFailure =
  | 'empty'
  | 'too-large'
  | 'queue-full'
  | 'no-child'
  | 'timeout'
  | 'crashed'
  | 'memory'
  | 'bad-answer'
  | 'closed'
  | 'refused-by-child';

/** One file's answer from the pool: every print of its pictures, or the reason it has none. */
export type FingerprintOutcome =
  | { readonly ok: true; readonly prints: readonly Print[] }
  | { readonly ok: false; readonly reason: FingerprintFailure; readonly detail?: string };

export interface PoolOptions {
  /** Files read at once. Default 2. */
  readonly size?: number;
  /** Files that may wait for a place. Beyond it a file is refused as queue-full. Default 4. */
  readonly queueLimit?: number;
  /** Wall-clock time one file may take. Default 15 s. */
  readonly timeoutMs?: number;
  /** The file the child runs: dist/reader/fingerprint-child.js in the image. */
  readonly childEntry?: string;
  /** Node flags for the child, before its entry. Default: the lock (see lockedExecArgv). */
  readonly childExecArgv?: readonly string[];
  /** Arguments after the entry (test fixtures only). */
  readonly childArgs?: readonly string[];
}

const DEFAULTS = { size: 2, queueLimit: 4, timeoutMs: 15_000 } as const;

const HERE = dirname(fileURLToPath(import.meta.url));
const HASH = /^[A-Za-z0-9+/]{43}=$/;
const FRAME_LIMIT_BYTES = 64 * 1024 * 1024;
const ANSWER_LIMIT_CHARS = 1024 * 1024;

/**
 * The flags the child starts under: no read outside the package, no child
 * process, no addons beyond sharp's, and a V8 heap cap. The container is the
 * real boundary; these flags are a second fence inside it.
 */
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

export interface FingerprintPool {
  fingerprint(bytes: Buffer): Promise<FingerprintOutcome>;
  close(): void;
}

export function createFingerprintPool(options: PoolOptions = {}): FingerprintPool {
  const size = options.size ?? DEFAULTS.size;
  const queueLimit = options.queueLimit ?? DEFAULTS.queueLimit;
  const timeoutMs = options.timeoutMs ?? DEFAULTS.timeoutMs;
  const entry = options.childEntry ?? defaultChildEntry();
  const execArgv = options.childExecArgv ?? lockedExecArgv(resolve(HERE, '..', '..'));
  const childArgs = options.childArgs ?? [];
  const queue: Job[] = [];
  const live = new Set<ChildProcess>();
  let running = 0;
  let closed = false;

  function dispatch(): void {
    while (running < size && queue.length > 0) {
      const job = queue.shift();
      if (job === undefined) return;
      running += 1;
      void runOne(job).then(() => {
        running -= 1;
        dispatch();
      });
    }
  }

  /** Reads one file in a fresh child. Resolves once the job has its outcome and the child is gone. */
  function runOne(job: Job): Promise<void> {
    return new Promise<void>((done) => {
      let settled = false;
      let text = '';
      let child: ChildProcess;
      try {
        child = spawn(process.execPath, [...execArgv, entry, ...childArgs], {
          env: {},
          cwd: dirname(entry),
          stdio: ['pipe', 'pipe', 'ignore'],
        });
      } catch {
        job.resolve({ ok: false, reason: 'no-child' });
        return done();
      }
      live.add(child);

      const settle = (outcome: FingerprintOutcome): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        live.delete(child);
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        job.resolve(outcome);
        done();
      };
      const timer = setTimeout(() => settle(failure('timeout')), timeoutMs);

      child.on('error', () => settle(failure('no-child')));
      // 'close' follows the last byte of the answer, so the answer is read in full before a crash is known.
      child.on('close', () => settle(failure(closed ? 'closed' : 'crashed')));
      child.stdin?.on('error', () => undefined);
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        text += chunk;
        const newline = text.indexOf('\n');
        if (newline < 0) {
          if (text.length > ANSWER_LIMIT_CHARS) settle(failure('bad-answer'));
          return;
        }
        const outcome = answerOutcome(text.slice(0, newline));
        settle(outcome);
      });

      const header = Buffer.alloc(4);
      header.writeUInt32BE(job.bytes.length, 0);
      child.stdin?.write(header);
      child.stdin?.write(job.bytes);
    });
  }

  return {
    fingerprint(bytes: Buffer): Promise<FingerprintOutcome> {
      return new Promise((resolve) => {
        const job: Job = { bytes, resolve };
        if (closed) return resolve(failure('closed'));
        if (bytes.length === 0) return resolve({ ok: false, reason: 'empty' });
        if (bytes.length > FRAME_LIMIT_BYTES) return resolve({ ok: false, reason: 'too-large' });
        if (running + queue.length >= size + queueLimit) return resolve(failure('queue-full'));
        queue.push(job);
        dispatch();
      });
    },
    close(): void {
      closed = true;
      for (const job of queue.splice(0)) job.resolve(failure('closed'));
      for (const child of live) child.kill('SIGKILL');
    },
  };
}

function failure(reason: FingerprintFailure): FingerprintOutcome {
  return { ok: false, reason };
}

/** An answer line as the child writes it, as an outcome. Anything the protocol does not allow is a bad answer. */
function answerOutcome(line: string): FingerprintOutcome {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return failure('bad-answer');
  }
  if (typeof value !== 'object' || value === null) return failure('bad-answer');
  const record = value as Record<string, unknown>;
  if (record.ok === false && typeof record.reason === 'string') {
    // The child cannot load its decoder: no child can serve, so this is a service fault, not a bad file.
    if (record.reason === 'decoder-unavailable') return failure('no-child');
    return { ok: false, reason: 'refused-by-child', detail: record.reason };
  }
  if (record.ok !== true || !Array.isArray(record.frames) || record.frames.length === 0) {
    return failure('bad-answer');
  }
  const prints: Print[] = [];
  for (const frame of record.frames as unknown[]) {
    if (typeof frame !== 'object' || frame === null) return failure('bad-answer');
    const { hash, quality } = frame as Record<string, unknown>;
    if (typeof hash !== 'string' || !HASH.test(hash)) return failure('bad-answer');
    if (typeof quality !== 'number' || !Number.isFinite(quality)) return failure('bad-answer');
    prints.push({ hash, quality });
  }
  return { ok: true, prints };
}
