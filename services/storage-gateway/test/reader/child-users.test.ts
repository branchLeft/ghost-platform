import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  clearUid,
  listUidProcesses,
  procClearDeps,
  type ClearDeps,
} from '../../src/reader/child-users.js';
import {
  CHILD_UIDS_ENV,
  childUidsFor,
  readerSettings,
  ReaderConfigError,
} from '../../src/reader/config.js';
import {
  createFingerprintPool,
  type FingerprintOutcome,
  type FingerprintPool,
  type SpawnChild,
} from '../../src/reader/fingerprint-pool.js';

// The reader's children run as users of their own (review, 24 Dec: three High). The rules that decide
// whether the reader starts, the clearing of a child user after each file, and the pool's places per
// user. The children here are fakes that answer as the protocol says; the real child is tested in
// compiled-reader.test.ts.

const HASH = 'LEsRNAAAggBVSyxLETSCABE0LEsRNFVLETQsS14BETQ=';
const ANSWER_OK = JSON.stringify({ ok: true, frames: [{ hash: HASH, quality: 60 }] });

describe('the child users the setting names', () => {
  it('a reader that is not user 0 without the setting runs its children as itself', () => {
    expect(childUidsFor({}, 1000)).toBeUndefined();
    expect(readerSettings({}, 1000).childUids).toBeUndefined();
  });

  it('refuses to run as user 0 without the setting, and names the setting, not a value', () => {
    expect(() => childUidsFor({}, 0)).toThrow(ReaderConfigError);
    expect(() => childUidsFor({}, 0)).toThrow(CHILD_UIDS_ENV);
  });

  it('refuses the setting when the reader is not user 0: it cannot give the children their users', () => {
    expect(() => childUidsFor({ [CHILD_UIDS_ENV]: '60201,60202' }, 1000)).toThrow(/not user 0/);
  });

  it('takes two numbers from user 0', () => {
    expect(childUidsFor({ [CHILD_UIDS_ENV]: '60201,60202' }, 0)).toEqual([60201, 60202]);
    expect(readerSettings({ [CHILD_UIDS_ENV]: '60201,60202' }, 0).childUids).toEqual([
      60201, 60202,
    ]);
  });

  it.each([
    ['one number', '60201'],
    ['three numbers', '60201,60202,60203'],
    ['a space', '60201, 60202'],
    ['a sign', '-1,60202'],
    ['a letter', '6020a,60202'],
    ['an empty value', ''],
    ['a value of eleven digits', '60201,12345678901'],
  ])('refuses a malformed setting (%s)', (_name, value) => {
    expect(() => childUidsFor({ [CHILD_UIDS_ENV]: value }, 0)).toThrow(/two numbers/);
  });

  it("refuses a number equal to the parent's (0, which the reader is)", () => {
    expect(() => childUidsFor({ [CHILD_UIDS_ENV]: '0,60202' }, 0)).toThrow(/not a child user/);
  });

  it('refuses a number above the 32-bit range, and the parent number', () => {
    expect(() => childUidsFor({ [CHILD_UIDS_ENV]: '60201,2147483647' }, 0)).toThrow(
      /not a child user/
    );
    expect(() => childUidsFor({ [CHILD_UIDS_ENV]: '60201,2147483646' }, 0)).not.toThrow();
  });

  it('refuses the same number twice', () => {
    expect(() => childUidsFor({ [CHILD_UIDS_ENV]: '60201,60201' }, 0)).toThrow(/different/);
  });
});

describe('listing the processes of a user', () => {
  let proc = '';
  beforeEach(async () => {
    proc = await mkdtemp(join(tmpdir(), 'reader-proc-'));
  });
  afterEach(async () => {
    await rm(proc, { recursive: true, force: true });
  });

  async function makeProcess(pid: string, uid: number | undefined): Promise<void> {
    await mkdir(join(proc, pid));
    if (uid !== undefined) {
      await writeFile(
        join(proc, pid, 'status'),
        `Name:\tfake\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\nGid:\t${uid}\n`
      );
    }
  }

  it('finds the processes whose real user is the number, and no others', async () => {
    await makeProcess('100', 60201);
    await makeProcess('101', 0);
    await makeProcess('102', 60202);
    await makeProcess('103', 60201);
    await mkdir(join(proc, 'self'));
    await writeFile(join(proc, 'not-a-process'), '');
    await makeProcess('104', undefined); // a process that ended while it was read: no status file
    expect(listUidProcesses(60201, proc).sort()).toEqual([100, 103]);
    expect(listUidProcesses(60203, proc)).toEqual([]);
  });

  it('throws when the process folder cannot be read (no /proc here: the child user cannot be cleared)', () => {
    expect(() => listUidProcesses(60201, join(proc, 'missing'))).toThrow();
  });
});

describe('clearing a child user', () => {
  it('kills every process of the user and reports it clear', async () => {
    let alive = [7, 8];
    const killed: number[] = [];
    const deps: ClearDeps = {
      list: () => alive,
      kill: (pid) => {
        killed.push(pid);
        alive = alive.filter((p) => p !== pid);
      },
      wait: async () => undefined,
    };
    expect(await clearUid(60201, deps)).toBe(true);
    expect(killed.sort()).toEqual([7, 8]);
  });

  it('reports a user that stays busy after every round as not clear', async () => {
    const deps: ClearDeps = {
      list: () => [9],
      kill: () => undefined,
      wait: async () => undefined,
    };
    expect(await clearUid(60201, deps)).toBe(false);
  });

  it('reports a user whose processes cannot be listed as not clear', async () => {
    const deps: ClearDeps = {
      list: () => {
        throw new Error('no proc');
      },
      kill: () => undefined,
      wait: async () => undefined,
    };
    expect(await clearUid(60201, deps)).toBe(false);
  });

  it('the default deps end a process by its number and wait, and a number that is gone is no failure', async () => {
    const deps = procClearDeps();
    expect(() => deps.kill(2_147_483_647)).not.toThrow();
    await expect(deps.wait(1)).resolves.toBeUndefined();
  });
});

/**
 * A child that answers the protocol once its file is in: the text as its line, `raw:` text with no line end (it
 * never closes), `crash` (no answer, then it closes), `hang`, or `spawn-error` (it cannot be started).
 */
type Plan = string | 'crash' | 'hang' | 'spawn-error';

function fakeChild(plan: Plan): ChildProcess {
  const child = new EventEmitter();
  const stdout = new PassThrough();
  let started = false;
  const stdin = new Writable({
    write(_chunk, _encoding, callback) {
      if (!started && plan !== 'hang') {
        started = true;
        setImmediate(() => {
          if (plan === 'crash') {
            child.emit('close', null, null);
          } else if (plan.startsWith('raw:')) {
            stdout.write(plan.slice(4));
          } else {
            stdout.write(`${plan}\n`);
            child.emit('close', 0, null);
          }
        });
      }
      callback();
    },
  });
  return Object.assign(child, {
    stdin,
    stdout,
    stderr: null,
    exitCode: null,
    signalCode: null,
    // A killed child ends: its pipes close, as a real one's do.
    kill: () => {
      setImmediate(() => child.emit('close', null, 'SIGKILL'));
      return true;
    },
  }) as unknown as ChildProcess;
}

interface Harness {
  readonly pool: FingerprintPool;
  readonly spawned: SpawnOptions[];
  readonly cleared: number[];
}

/** A pool whose children are fakes. `plans` gives each child its plan in turn; `uncleared` lists users that cannot be cleared. */
function harness(
  plans: readonly Plan[],
  options: {
    childUids?: readonly number[];
    uncleared?: readonly number[];
    timeoutMs?: number;
    queueLimit?: number;
    onUnclearable?: () => void;
  } = {}
): Harness {
  const spawned: SpawnOptions[] = [];
  const cleared: number[] = [];
  const uncleared = new Set(options.uncleared ?? []);
  let next = 0;
  const spawnChild: SpawnChild = (_command, _args, spawnOptions) => {
    spawned.push(spawnOptions);
    const plan = plans[next] ?? ANSWER_OK;
    next += 1;
    if (plan === 'spawn-error') throw new Error('no such user');
    return fakeChild(plan === 'ok' ? ANSWER_OK : plan);
  };
  const pool = createFingerprintPool({
    childEntry: '-e',
    childExecArgv: [],
    childArgs: [],
    childUids: options.childUids,
    timeoutMs: options.timeoutMs ?? 2_000,
    queueLimit: options.queueLimit,
    onUnclearable: options.onUnclearable ?? ((): void => undefined),
    spawnChild,
    clearDeps: {
      list: (uid) => {
        cleared.push(uid);
        if (uncleared.has(uid)) throw new Error('cannot read the process table');
        return [];
      },
      kill: () => undefined,
      wait: async () => undefined,
    },
  });
  return { pool, spawned, cleared };
}

const FILE = Buffer.from('a picture');

describe('the pool runs each child as one of the users', () => {
  it('starts each child as a user and group of the setting, and no two children at once share one', async () => {
    const h = harness(['ok', 'ok', 'ok'], { childUids: [60201, 60202] });
    const outcomes = await Promise.all([h.pool.fingerprint(FILE), h.pool.fingerprint(FILE)]);
    expect(outcomes.every((o) => o.ok)).toBe(true);
    const users = h.spawned.map((o) => [o.uid, o.gid]).sort();
    expect(users).toEqual([
      [60201, 60201],
      [60202, 60202],
    ]);
    h.pool.close();
  });

  it('gives a child the user and group of its place, and clears that user before the next file', async () => {
    const h = harness(['ok', 'ok'], { childUids: [60201, 60202] });
    expect((await h.pool.fingerprint(FILE)).ok).toBe(true);
    expect(h.cleared).toEqual([h.spawned[0]?.uid]);
    expect((await h.pool.fingerprint(FILE)).ok).toBe(true);
    // The users are taken in turn: the one just cleared goes to the back of the line.
    expect(h.spawned[1]?.uid).toBe(60202);
    h.pool.close();
  });

  it('runs its children as the reader itself when no users are given, and clears nothing', async () => {
    const h = harness(['ok'], {});
    expect((await h.pool.fingerprint(FILE)).ok).toBe(true);
    expect(h.spawned[0]).not.toHaveProperty('uid');
    expect(h.cleared).toEqual([]);
    h.pool.close();
  });

  it('a user that cannot be cleared is not used again, and the file that found it is refused', async () => {
    const h = harness(['ok', 'ok', 'ok'], { childUids: [60201, 60202], uncleared: [60201] });
    const first: FingerprintOutcome = await h.pool.fingerprint(FILE);
    expect(first).toEqual({ ok: false, reason: 'not-cleared' });
    // The other user still reads; the retired one never comes back.
    expect((await h.pool.fingerprint(FILE)).ok).toBe(true);
    expect((await h.pool.fingerprint(FILE)).ok).toBe(true);
    expect(h.spawned.map((o) => o.uid)).toEqual([60201, 60202, 60202]);
    h.pool.close();
  });

  it('with every user retired, a file gets no child and the pool says no-child, never waiting for ever', async () => {
    const h = harness(['ok', 'ok'], { childUids: [60201, 60202], uncleared: [60201, 60202] });
    expect(await h.pool.fingerprint(FILE)).toEqual({ ok: false, reason: 'not-cleared' });
    expect(await h.pool.fingerprint(FILE)).toEqual({ ok: false, reason: 'not-cleared' });
    expect(h.pool.hasPlace()).toBe(false);
    expect(await h.pool.fingerprint(FILE)).toEqual({ ok: false, reason: 'no-child' });
    h.pool.close();
  });

  it('a file waiting when the last user is retired is refused no-child', async () => {
    const h = harness(['hang', 'ok'], { childUids: [60201], uncleared: [60201], timeoutMs: 40 });
    const running = h.pool.fingerprint(FILE);
    const waiting = h.pool.fingerprint(FILE);
    expect(await running).toEqual({ ok: false, reason: 'not-cleared' });
    expect(await waiting).toEqual({ ok: false, reason: 'no-child' });
    h.pool.close();
  });

  it('a child that cannot be started gives no answer and its user is still cleared', async () => {
    const h = harness(['spawn-error', 'ok'], { childUids: [60201] });
    expect(await h.pool.fingerprint(FILE)).toEqual({ ok: false, reason: 'no-child' });
    expect(h.cleared).toEqual([60201]);
    expect((await h.pool.fingerprint(FILE)).ok).toBe(true);
    h.pool.close();
  });
});

describe('a child that does not answer the protocol', () => {
  it('a child that dies without an answer is crashed for its file alone; the next file reads', async () => {
    const h = harness(['crash', 'ok'], { childUids: [60201] });
    expect(await h.pool.fingerprint(FILE)).toEqual({ ok: false, reason: 'crashed' });
    expect((await h.pool.fingerprint(FILE)).ok).toBe(true);
    h.pool.close();
  });

  it('a child that hangs is timed out and killed', async () => {
    const h = harness(['hang'], { timeoutMs: 40 });
    expect(await h.pool.fingerprint(FILE)).toEqual({ ok: false, reason: 'timeout' });
    h.pool.close();
  });

  it('an answer that is not JSON, not the protocol, or a bad hash is a bad answer', async () => {
    const h = harness(
      [
        'not json',
        '{"ok":true}',
        '{"ok":true,"frames":[{"hash":"short","quality":1}]}',
        '{"ok":true,"frames":[{"hash":"' + HASH + '","quality":"high"}]}',
        '{"ok":true,"frames":[null]}',
        '{"ok":true,"frames":[]}',
        'raw:' + 'x'.repeat(1024 * 1024 + 10),
        'null',
        '42',
      ],
      {}
    );
    for (let i = 0; i < 9; i += 1) {
      expect(await h.pool.fingerprint(FILE)).toEqual({ ok: false, reason: 'bad-answer' });
    }
    h.pool.close();
  });

  it('a child that refuses its file gives that refusal back, and a decoder-unavailable answer is a service fault', async () => {
    const h = harness(
      ['{"ok":false,"reason":"unreadable"}', '{"ok":false,"reason":"decoder-unavailable"}'],
      {}
    );
    expect(await h.pool.fingerprint(FILE)).toEqual({
      ok: false,
      reason: 'refused-by-child',
      detail: 'unreadable',
    });
    expect(await h.pool.fingerprint(FILE)).toEqual({ ok: false, reason: 'no-child' });
    h.pool.close();
  });
});

describe('the places of the pool', () => {
  it("with no options, the pool reads from the reader's own child and closes without a child running", () => {
    const pool = createFingerprintPool();
    expect(pool.hasPlace()).toBe(true);
    pool.close();
    expect(pool.hasPlace()).toBe(false);
  });

  it('a retired user leaves its place empty: a waiting file takes the other user once it is free', async () => {
    const h = harness(['ok', 'hang', 'ok'], {
      childUids: [60201, 60202],
      uncleared: [60201],
      timeoutMs: 60,
    });
    // The first file takes 60201, which cannot be cleared: it is retired, and its file is refused.
    expect(await h.pool.fingerprint(FILE)).toEqual({ ok: false, reason: 'not-cleared' });
    const hanging = h.pool.fingerprint(FILE); // takes 60202 and hangs until its time limit
    const waiting = h.pool.fingerprint(FILE); // no free user left: waits for 60202
    expect(await hanging).toEqual({ ok: false, reason: 'timeout' });
    expect((await waiting).ok).toBe(true);
    expect(h.spawned.map((o) => o.uid)).toEqual([60201, 60202, 60202]);
    h.pool.close();
  });

  it('a file that sender leaves while it waits leaves the line at once; one that leaves while read stops its child', async () => {
    const h = harness(['hang', 'ok'], { childUids: [60201], timeoutMs: 5_000 });
    const controller = new AbortController();
    const running = h.pool.fingerprint(FILE, controller.signal);
    const waiting = new AbortController();
    const queued = h.pool.fingerprint(FILE, waiting.signal);
    waiting.abort();
    expect(await queued).toEqual({ ok: false, reason: 'abandoned' });
    controller.abort();
    expect(await running).toEqual({ ok: false, reason: 'abandoned' });
    h.pool.close();
  });

  it('a file that its sender gave up before it started is abandoned at once', async () => {
    const h = harness([], {});
    const controller = new AbortController();
    controller.abort();
    expect(await h.pool.fingerprint(FILE, controller.signal)).toEqual({
      ok: false,
      reason: 'abandoned',
    });
    h.pool.close();
  });

  it('files past the places and the queue are refused queue-full; closing the pool ends the waiting files as closed', async () => {
    const h = harness(['hang', 'hang', 'hang'], {
      childUids: [60201, 60202],
      queueLimit: 1,
      timeoutMs: 5_000,
    });
    const a = h.pool.fingerprint(FILE);
    const b = h.pool.fingerprint(FILE);
    const c = h.pool.fingerprint(FILE);
    expect(await h.pool.fingerprint(FILE)).toEqual({ ok: false, reason: 'queue-full' });
    h.pool.close();
    expect(await c).toEqual({ ok: false, reason: 'closed' });
    expect((await a).ok).toBe(false);
    expect((await b).ok).toBe(false);
  });

  it('a closed pool refuses a file at once', async () => {
    const h = harness([], {});
    h.pool.close();
    expect(await h.pool.fingerprint(FILE)).toEqual({ ok: false, reason: 'closed' });
  });
});
