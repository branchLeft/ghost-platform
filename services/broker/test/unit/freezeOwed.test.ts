import { existsSync } from 'node:fs';
import { mkdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SlotName } from '@branchleft/ghost-platform-render-core';
import {
  clearFreezeOwed,
  FREEZE_OWED_OVERDUE_MS,
  markFreezeOwed,
  readFreezeOwed,
  startFreezeOwedRetrier,
} from '../../src/freezeOwed.js';
import type { BrokerDeps } from '../../src/app.js';
import { HostConflictError } from '../../src/slotsFile.js';
import { retryOwedFreeze } from '../../src/app.js';
import { readSlotState } from '../../src/stateStore.js';
import type { DetachReceipt } from '../../src/wrapper.js';
import { demoDescriptor } from '../helpers/fixtures.js';
import { startTestBroker, type TestBroker } from '../helpers/testBroker.js';

const SLOT = '0' as SlotName;
const RECEIPT: DetachReceipt = { entry: '0-1', sha256: 'a'.repeat(64), bytes: 4096 };

/** The record is cleared on the server's `finish`, which can land after the client has its answer. */
async function waitForOwed(dir: string, present: boolean): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if ((await readFreezeOwed(dir, SLOT, Date.now())).present === present) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function owedFile(b: TestBroker): string {
  return join(b.stateDir, `${SLOT}.freeze-owed`);
}

async function wrapperVerbs(b: TestBroker): Promise<string[]> {
  if (!existsSync(b.wrapperLogPath)) return [];
  const { readFile } = await import('node:fs/promises');
  return (await readFile(b.wrapperLogPath, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as string[]).join(' '));
}

describe('a freeze owed', () => {
  let broker: TestBroker | undefined;

  afterEach(async () => {
    await broker?.close();
    broker = undefined;
  });

  async function running(options?: Parameters<typeof startTestBroker>[0]): Promise<TestBroker> {
    const b = await startTestBroker(options);
    broker = b;
    const reconcile = await b.signedFetch('POST', '/reconcile', {
      slot: '0',
      descriptor: demoDescriptor(),
    });
    expect(reconcile.status).toBe(200);
    return b;
  }

  it('is on disk before the first detach try, and cleared by the confirmed detach', async () => {
    let seenOnDisk: boolean | undefined;
    const b = await running({
      wrapDeps: (deps) => ({
        ...deps,
        wrapper: {
          ...deps.wrapper,
          detach: async () => {
            seenOnDisk = existsSync(owedFile(b));
            return RECEIPT;
          },
        },
      }),
    });

    expect((await b.signedFetch('POST', '/freeze', { slot: '0' })).status).toBe(200);

    expect(seenOnDisk).toBe(true);
    await waitForOwed(b.stateDir, false);
    expect(existsSync(owedFile(b))).toBe(false);
  });

  it('stays on disk through a try refused as locked, and is still there after the freeze takes', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const inDetach = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const b = await running({
      wrapDeps: (deps) => ({
        ...deps,
        wrapper: {
          ...deps.wrapper,
          detach: async () => {
            entered();
            await gate;
            return RECEIPT;
          },
        },
      }),
    });

    const first = b.signedFetch('POST', '/freeze', { slot: '0' });
    await inDetach;
    const second = await b.signedFetch('POST', '/freeze', { slot: '0' });
    expect(second.status).toBe(409);
    expect(((await second.json()) as { reason?: string }).reason).toBe('locked');
    expect((await readFreezeOwed(b.stateDir, SLOT, Date.now())).present).toBe(true);

    release();
    expect((await first).status).toBe(200);
    await waitForOwed(b.stateDir, false);
    expect((await readFreezeOwed(b.stateDir, SLOT, Date.now())).present).toBe(false);
  });

  it('refuses a reset while the record stands, even with the slot running and no evidence held', async () => {
    const b = await running();
    await markFreezeOwed(b.stateDir, SLOT);

    const reset = await b.signedFetch('POST', '/reset', { slot: '0' });

    expect(reset.status).toBe(409);
    expect(((await reset.json()) as { reason?: string }).reason).toBe('held-evidence');
    expect((await wrapperVerbs(b)).filter((v) => v.endsWith('reset'))).toEqual([]);
  });

  it('counts an unreadable or malformed record as owed', async () => {
    const b = await running();
    await writeFile(owedFile(b), '{not json');

    expect((await readFreezeOwed(b.stateDir, SLOT, Date.now())).present).toBe(true);
    expect((await b.signedFetch('POST', '/reset', { slot: '0' })).status).toBe(409);
  });

  it('is not cleared by time: a failed try and an old record leave it standing', async () => {
    const b = await running({
      wrapDeps: (deps) => ({
        ...deps,
        wrapper: {
          ...deps.wrapper,
          detach: async () => {
            throw new Error('wrapper sabotage failure');
          },
        },
      }),
    });
    expect((await b.signedFetch('POST', '/freeze', { slot: '0' })).status).toBe(503);
    const longAgo = new Date(Date.now() - 10 * FREEZE_OWED_OVERDUE_MS);
    await utimes(owedFile(b), longAgo, longAgo);

    const reading = await readFreezeOwed(b.stateDir, SLOT, Date.now());
    expect(reading.present).toBe(true);
    expect((await b.signedFetch('POST', '/reset', { slot: '0' })).status).toBe(409);
  });

  it('is retried by the broker on the pause until a try takes; the record stands until a caller collects the receipt', async () => {
    let attempts = 0;
    let deps!: BrokerDeps;
    const b = await running({
      wrapDeps: (d) => {
        deps = {
          ...d,
          wrapper: {
            ...d.wrapper,
            detach: async () => {
              attempts += 1;
              if (attempts === 1) throw new Error('wrapper sabotage failure');
              return RECEIPT;
            },
          },
        };
        return deps;
      },
    });
    await markFreezeOwed(b.stateDir, SLOT);
    const logs: string[] = [];
    const retrier = startFreezeOwedRetrier({
      dir: b.stateDir,
      slots: [SLOT],
      intervalMs: 60_000_000,
      attempt: (slot) => retryOwedFreeze(deps, slot),
      log: (line) => logs.push(line),
    });
    try {
      await retrier.tick();
      expect((await readFreezeOwed(b.stateDir, SLOT, Date.now())).present).toBe(true);
      await retrier.tick();
      expect(attempts).toBe(2);
      expect((await readSlotState(b.stateDir, SLOT)).evidence).toBe('detached');
      // The retry handed the receipt to nobody: the record still stands.
      expect((await readFreezeOwed(b.stateDir, SLOT, Date.now())).present).toBe(true);
    } finally {
      retrier.stop();
    }
    // A caller's freeze collects the receipt, and only then is the record cleared.
    const collected = await b.signedFetch('POST', '/freeze', { slot: '0' });
    expect(collected.status).toBe(200);
    await waitForOwed(b.stateDir, false);
    expect((await readFreezeOwed(b.stateDir, SLOT, Date.now())).present).toBe(false);
  });

  it('refuses a reset after the broker retry detaches and before a caller collects the receipt', async () => {
    let deps!: BrokerDeps;
    const b = await running({
      wrapDeps: (d) => {
        deps = d;
        return d;
      },
    });
    await markFreezeOwed(b.stateDir, SLOT);
    await retryOwedFreeze(deps, SLOT);
    expect((await readSlotState(b.stateDir, SLOT)).evidence).toBe('detached');

    const early = await b.signedFetch('POST', '/reset', { slot: '0' });
    expect(early.status).toBe(409);
    expect((await wrapperVerbs(b)).filter((v) => v.endsWith('reset'))).toEqual([]);

    expect((await b.signedFetch('POST', '/freeze', { slot: '0' })).status).toBe(200);
    await waitForOwed(b.stateDir, false);
    expect((await b.signedFetch('POST', '/reset', { slot: '0' })).status).toBe(200);
  });

  it('keeps a detached receipt when a freeze lands mid-reset and the reset then fails', async () => {
    let gateOpen!: () => void;
    const gate = new Promise<void>((resolve) => {
      gateOpen = resolve;
    });
    let entered!: () => void;
    const inForget = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let armed = false;
    const b = await running({
      wrapDeps: (d) => {
        const forget = d.adminApi.forget?.bind(d.adminApi);
        return {
          ...d,
          adminApi: {
            ...d.adminApi,
            forget: async (slot: SlotName) => {
              if (armed) {
                entered();
                await gate;
              }
              await forget?.(slot);
            },
          },
        };
      },
    });
    expect((await b.signedFetch('POST', '/freeze', { slot: '0' })).status).toBe(200);

    armed = true;
    const reset = b.signedFetch('POST', '/reset', { slot: '0' });
    await inForget;
    // A freeze lands while the reset holds the lock: it writes its record and is refused as locked.
    const late = await b.signedFetch('POST', '/freeze', { slot: '0' });
    expect(late.status).toBe(409);
    expect((await readFreezeOwed(b.stateDir, SLOT, Date.now())).present).toBe(true);
    gateOpen();

    expect((await reset).status).toBe(503);
    const after = await readSlotState(b.stateDir, SLOT);
    expect(after.evidence).toBe('detached');
    expect(after.heldReceipt).toEqual(RECEIPT);

    const replay = await b.signedFetch('POST', '/freeze', { slot: '0' });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ evidence: 'detached', entry: RECEIPT.entry });
    await waitForOwed(b.stateDir, false);
    expect((await b.signedFetch('POST', '/reset', { slot: '0' })).status).toBe(200);
  });

  it('is reported overdue, once it is old, while it still stands', async () => {
    const b = await running({
      wrapDeps: (deps) => ({
        ...deps,
        wrapper: {
          ...deps.wrapper,
          detach: async () => {
            throw new Error('wrapper sabotage failure');
          },
        },
      }),
    });
    await markFreezeOwed(b.stateDir, SLOT);
    const longAgo = new Date(Date.now() - 2 * FREEZE_OWED_OVERDUE_MS);
    await utimes(owedFile(b), longAgo, longAgo);
    const logs: string[] = [];
    const retrier = startFreezeOwedRetrier({
      dir: b.stateDir,
      slots: [SLOT],
      intervalMs: 60_000_000,
      attempt: async (slot) => {
        await b.signedFetch('POST', '/freeze', { slot });
      },
      log: (line) => logs.push(line),
    });
    try {
      await retrier.tick();
    } finally {
      retrier.stop();
    }
    expect(logs).toContain('freeze owed overdue for slot "0"');
    expect(logs.join('\n')).not.toMatch(/\.freeze-owed|sha256|refus/);
  });

  it('a failed clear after the answer is logged with a fixed line, and the broker still answers', async () => {
    const logs: string[] = [];
    const b = await running({
      wrapDeps: (deps) => ({
        ...deps,
        log: (line: string) => {
          logs.push(line);
        },
      }),
    });
    // A directory where the record lives makes its removal fail after the answer is sent.
    await mkdir(owedFile(b));

    expect((await b.signedFetch('POST', '/freeze', { slot: '0' })).status).toBe(200);
    for (let i = 0; i < 100 && !logs.some((l) => l.includes('could not be cleared')); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    expect(logs).toContain('owed freeze record for slot "0" could not be cleared; it stands');
    expect((await readFreezeOwed(b.stateDir, SLOT, Date.now())).present).toBe(true);
    expect((await fetch(`${b.baseUrl}/status/0`)).status).toBe(200);
  });

  it('is cleared, with no detach, by the existing already-free rule', async () => {
    const b = await startTestBroker();
    broker = b;
    await markFreezeOwed(b.stateDir, SLOT);

    const res = await b.signedFetch('POST', '/freeze', { slot: '0' });

    expect(res.status).toBe(409);
    expect(((await res.json()) as { reason?: string }).reason).toBe('nothing-to-freeze');
    expect(existsSync(owedFile(b))).toBe(false);
    await clearFreezeOwed(b.stateDir, SLOT);
  });

  it('keeps the owed record when the caller hangs up before its answer is written', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const inDetach = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const b = await running({
      wrapDeps: (deps) => ({
        ...deps,
        wrapper: {
          ...deps.wrapper,
          detach: async () => {
            entered();
            await gate;
            return RECEIPT;
          },
        },
      }),
    });
    const controller = new AbortController();
    const caller = b
      .signedFetch('POST', '/freeze', { slot: '0' }, controller.signal)
      .catch(() => undefined);
    await inDetach;
    controller.abort();
    await caller;

    release();
    for (let i = 0; i < 100; i += 1) {
      if ((await readSlotState(b.stateDir, SLOT)).evidence === 'detached') break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect((await readSlotState(b.stateDir, SLOT)).evidence).toBe('detached');
    expect((await readFreezeOwed(b.stateDir, SLOT, Date.now())).present).toBe(true);

    // The next caller collects the receipt, and only then is the record cleared.
    expect((await b.signedFetch('POST', '/freeze', { slot: '0' })).status).toBe(200);
    await waitForOwed(b.stateDir, false);
    expect((await readFreezeOwed(b.stateDir, SLOT, Date.now())).present).toBe(false);
  });

  it('refuses a deploy while a freeze is owed, before any start', async () => {
    const b = await startTestBroker();
    broker = b;
    await markFreezeOwed(b.stateDir, SLOT);

    const res = await b.signedFetch('POST', '/reconcile', {
      slot: '0',
      descriptor: demoDescriptor(),
    });

    expect(res.status).toBe(409);
    expect(b.renderer.calls.length).toBe(0);
  });

  it('a freeze that lands mid-deploy and is refused as locked stops the failed deploy from wiping', async () => {
    let b!: TestBroker;
    let freezeStatus = 0;
    b = await startTestBroker({
      wrapDeps: (deps) => ({
        ...deps,
        wrapper: {
          ...deps.wrapper,
          start: async (slot) => {
            const freeze = await b.signedFetch('POST', '/freeze', { slot });
            freezeStatus = freeze.status;
            throw new Error('start sabotage failure');
          },
        },
      }),
    });
    broker = b;

    const res = await b.signedFetch('POST', '/reconcile', {
      slot: '0',
      descriptor: demoDescriptor(),
    });

    expect(freezeStatus).toBe(409);
    expect(res.status).toBe(503);
    expect((await wrapperVerbs(b)).filter((v) => v.endsWith('reset'))).toEqual([]);
    expect((await readFreezeOwed(b.stateDir, SLOT, Date.now())).present).toBe(true);
  });

  it('a freeze that lands mid-deploy stops a host-conflict teardown from wiping', async () => {
    let b!: TestBroker;
    let freezeStatus = 0;
    b = await startTestBroker({
      wrapDeps: (deps) => ({
        ...deps,
        wrapper: {
          ...deps.wrapper,
          start: async (slot) => {
            const freeze = await b.signedFetch('POST', '/freeze', { slot });
            freezeStatus = freeze.status;
            throw new HostConflictError('demo.example', '1' as SlotName);
          },
        },
      }),
    });
    broker = b;

    const res = await b.signedFetch('POST', '/reconcile', {
      slot: '0',
      descriptor: demoDescriptor(),
    });

    expect(freezeStatus).toBe(409);
    expect(res.status).toBe(503);
    expect((await wrapperVerbs(b)).filter((v) => v.endsWith('reset'))).toEqual([]);
    expect((await readFreezeOwed(b.stateDir, SLOT, Date.now())).present).toBe(true);
  });
});
