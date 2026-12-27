import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDrainClient } from '../../src/drainClient.js';
import { createDroppedOutcomes, type DroppedOutcomes } from '../../src/droppedOutcomes.js';
import { createLogger } from '../../src/log.js';

type RequestInit = NonNullable<Parameters<typeof fetch>[1]>;

// A stop must not wait on a dropped-mail report: the report stays on disk and
// is sent after the next start. Red first, then green.

describe('a stop does not wait for a dropped-mail report', () => {
  const target = { id: 'tenant-a', baseUrl: 'http://127.0.0.1:1', route: 'sweego' as const };
  let dir: string;
  let statePath: string;
  let sent: string[][];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dropped-outcomes-stop-'));
    statePath = join(dir, 'dropped-outcomes.json');
    sent = [];
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** A spool that never answers a report until the caller's signal aborts it, as a slow customer server does. */
  function hangingReporter(): DroppedOutcomes {
    return createDroppedOutcomes({
      client: {
        reportOutcomes: (_target, outcomes, signal) =>
          new Promise((_resolve, reject) => {
            sent.push(outcomes.map((o) => o.id));
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          }),
      },
      log: createLogger(() => {}),
      statePath,
    });
  }

  function answeringReporter(): DroppedOutcomes {
    return createDroppedOutcomes({
      client: {
        reportOutcomes: async (_target, outcomes) => {
          sent.push(outcomes.map((o) => o.id));
          return { recorded: outcomes.map((o) => o.id), alreadyHandled: [], unknown: [] };
        },
      },
      log: createLogger(() => {}),
      statePath,
    });
  }

  it('starts no report when the stop has already been signalled', async () => {
    const queue = hangingReporter();
    queue.dropped('tenant-a', 'm-1', 1);
    queue.acked({ acked: ['m-1'], alreadyHandled: [], unknown: [] });
    const stop = new AbortController();
    stop.abort(new Error('stopping'));
    await queue.flush(target, stop.signal);
    expect(sent).toEqual([]);
    expect(queue.pending).toBe(1);
    expect(readFileSync(statePath, 'utf8')).toContain('m-1');
  });

  it('abandons a report in flight when the stop arrives, returns at once, and sends it after the next start', async () => {
    const queue = hangingReporter();
    queue.dropped('tenant-a', 'm-1', 1);
    queue.acked({ acked: ['m-1'], alreadyHandled: [], unknown: [] });
    const stop = new AbortController();
    const flushing = queue.flush(target, stop.signal);
    setTimeout(() => stop.abort(new Error('stopping')), 10);
    const outcome = await Promise.race([
      flushing.then(() => 'returned' as const),
      new Promise<'still waiting'>((resolve) => setTimeout(() => resolve('still waiting'), 1000)),
    ]);
    expect(outcome).toBe('returned');
    expect(sent).toEqual([['m-1']]);
    expect(queue.pending).toBe(1);
    expect(readFileSync(statePath, 'utf8')).toContain('m-1');

    // The next start sends it at once: an aborted attempt is not a failure to wait out.
    const after = answeringReporter();
    expect(after.pending).toBe(1);
    await after.flush(target);
    expect(sent).toEqual([['m-1'], ['m-1']]);
    expect(after.pending).toBe(0);
  });
});

describe('the drain client keeps its own timeout when a stop signal is passed', () => {
  it('still gives up on a report that is never answered, even though a stop signal is passed', async () => {
    const client = createDrainClient({
      drainToken: 'token',
      drainTimeoutMs: 50,
      fetchImpl: ((_url: string | URL | Request, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
        })) as typeof fetch,
    });
    const stop = new AbortController();
    const outcome = await Promise.race([
      client
        .reportOutcomes(
          { id: 'tenant-a', baseUrl: 'http://127.0.0.1:1', route: 'sweego' as const },
          [{ id: 'm-1', drainCount: 1, outcome: 'failed', severity: 'permanent', message: 'x' }],
          stop.signal,
        )
        .then(
          () => 'resolved' as const,
          () => 'rejected' as const,
        ),
      new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 1000)),
    ]);
    expect(outcome).toBe('rejected');
  });
});
