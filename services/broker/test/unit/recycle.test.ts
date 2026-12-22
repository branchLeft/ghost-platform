import { readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  hashIdOf,
  parseSlotLeaseRecord,
  type LeaseId,
  type SlotName,
  type Slug,
} from '@branchleft/ghost-platform-render-core';
import type { BrokerDeps } from '../../src/app.js';
import { slotDir } from '../../src/slotPorts.js';
import { readSlotState, recoverCrashedSlots, writeSlotState } from '../../src/stateStore.js';
import { descriptorForSlot } from '../helpers/fixtures.js';
import { startTestBroker, type TestBroker } from '../helpers/testBroker.js';

// The recycle: after `/reset` the previous occupant's slot directory, gate
// cookie and unsent mail are gone before the slot is `free`, so the next lease
// starts from nothing. The mail is purged by the wrapper's own `reset` on demo1
// (occupancy key minted and purged by the host; proved in
// demo-host/provision/test_branchleft_slot.py), so the broker names no lease.
// Each residue below is a control: its assertion goes red when the matching
// step of `handleReset` is removed.

const ZONE = 'demo-domain.example.test';

function hashOf(tag: string): string {
  return `$argon2id$v=19$m=65536,t=3,p=4$c2FsdA$${Buffer.from(tag).toString('base64url')}`;
}

/** A demo descriptor for `slot` under a given never-reused hostname label and gate hash. */
function lease(slot: SlotName, sub: string, hash: string) {
  return descriptorForSlot(slot, {
    slug: `demo-${sub}` as Slug,
    siteUrl: `https://${sub}.${ZONE}` as never,
    hostname: { kind: 'ours', sub, gated: true },
    gate: { kind: 'passphrase', argon2idHash: hash },
  });
}

/**
 * The spool, standing in for `mailgun-shim`'s store on demo1: one message per
 * (slot, id), unsent. The wrapper's `reset` removes exactly the messages of
 * the slot it is given, as the host's occupancy purge does (the host side is
 * proved in `test_branchleft_slot.py`). The broker passes the slot and nothing
 * else: `resetCalls` records what it passed.
 */
class FakeSpool {
  readonly messages: { slot: string; id: string }[] = [];
  readonly resetCalls: unknown[][] = [];
  submit(slot: string, id: string): void {
    this.messages.push({ slot, id });
  }
  purgeSlot(slot: string): void {
    for (let i = this.messages.length - 1; i >= 0; i -= 1) {
      if (this.messages[i]!.slot === slot) this.messages.splice(i, 1);
    }
  }
}

interface Rig {
  readonly broker: TestBroker;
  readonly spool: FakeSpool;
  readonly events: string[];
  readonly slotDirBase: string;
  readonly knobs: { failWrapperReset: boolean };
}

async function startRig(options: { wipeSlotDirectory?: boolean } = {}): Promise<Rig> {
  const spool = new FakeSpool();
  const events: string[] = [];
  const knobs = { failWrapperReset: false };
  let slotDirBase = '';
  const broker = await startTestBroker({
    wrapDeps(deps: BrokerDeps): BrokerDeps {
      slotDirBase = deps.slotDirBase;
      return {
        ...deps,
        wrapper: {
          ...deps.wrapper,
          // The real wrapper empties the slot directory and purges the
          // occupant's mail and credential (demo-host/provision
          // `branchleft_slot.py`, proved in test_recycle_residue.py and
          // test_branchleft_slot.py); this stand-in does the same so the
          // residue check can see it.
          async reset(...args: [SlotName]) {
            const [slot] = args;
            events.push('wrapper-reset');
            spool.resetCalls.push([...args]);
            if (knobs.failWrapperReset) throw new Error('wrapper failed');
            await deps.wrapper.reset(slot);
            spool.purgeSlot(slot);
            if (options.wipeSlotDirectory ?? true) {
              await rm(slotDir(slotDirBase, slot), { recursive: true, force: true });
            }
          },
        },
      };
    },
  });
  return { broker, spool, events, slotDirBase, knobs };
}

async function readLease(broker: TestBroker, slot: string) {
  try {
    const text = await readFile(join(broker.leaseDir, `${slot}.json`), 'utf8');
    return parseSlotLeaseRecord(text, slot as SlotName);
  } catch (err) {
    if ((err as { code?: unknown }).code === 'ENOENT') return null;
    throw err;
  }
}

async function slotsFileHosts(broker: TestBroker): Promise<string[]> {
  try {
    const parsed = JSON.parse(await readFile(broker.slotsPath, 'utf8')) as {
      slots: { host: string }[];
    };
    return parsed.slots.map((entry) => entry.host);
  } catch (err) {
    if ((err as { code?: unknown }).code === 'ENOENT') return [];
    throw err;
  }
}

/**
 * The residue check: everything of the previous occupant that is still
 * reachable. Empty means the slot can be handed to the next lease.
 */
async function residueOf(
  rig: Rig,
  previous: { slot: SlotName; lease: LeaseId; host: string }
): Promise<string[]> {
  const found: string[] = [];
  const { broker, spool } = rig;

  // The slot's gate cookie names this lease and the gate admits it only
  // while the slot's lease record still carries it (services/demo-gate).
  const record = await readLease(broker, previous.slot);
  if (record?.lease === previous.lease) found.push('cookie: the old lease record still stands');
  // The slot's directory and what the wrapper empties with it.
  const dir = slotDir(rig.slotDirBase, previous.slot);
  const left = await readdir(dir).catch(() => [] as string[]);
  if (left.length > 0) found.push(`data: slot directory still holds ${left.join(', ')}`);
  // Unsent mail the slot's occupant queued.
  const mail = spool.messages.filter((m) => m.slot === previous.slot);
  if (mail.length > 0) found.push(`mail: ${mail.length} unsent message(s) of the old occupant`);
  // The hostname: the gate no longer answers for it. Its retirement in the
  // register is the caller's step on ops1 (the reaper), not the broker's.
  if ((await slotsFileHosts(broker)).includes(previous.host)) {
    found.push('hostname: the gate still answers for it');
  }
  return found;
}

describe('the recycle: /reset leaves no residue of the previous occupant', () => {
  let rig: Rig | undefined;

  afterEach(async () => {
    await rig?.broker.close();
    rig = undefined;
  });

  async function occupy(sub: string, hash: string, slot: SlotName = '0' as SlotName) {
    const r = rig!;
    const res = await r.broker.signedFetch('POST', '/reconcile', {
      slot,
      descriptor: lease(slot, sub, hash),
    });
    expect(res.status).toBe(200);
    const record = await readLease(r.broker, slot);
    expect(record).not.toBeNull();
    return { slot, lease: record!.lease, host: `${sub}.${ZONE}` };
  }

  it('sees the residue before the reset, and none after it', async () => {
    rig = await startRig();
    const a = await occupy('aaaa-first', hashOf('one'));
    rig.spool.submit(a.slot, 'half-finished-newsletter');

    expect(await residueOf(rig, a)).toEqual([
      'cookie: the old lease record still stands',
      expect.stringContaining('data: slot directory still holds'),
      'mail: 1 unsent message(s) of the old occupant',
      'hostname: the gate still answers for it',
    ]);

    const res = await rig.broker.signedFetch('POST', '/reset', { slot: '0' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ slot: '0', phase: 'free' });

    expect(await residueOf(rig, a)).toEqual([]);
  });

  it("purges the recycled slot's mail and not another slot's, naming no lease to the wrapper", async () => {
    rig = await startRig();
    await occupy('aaaa-first', hashOf('one'));
    await occupy('bbbb-other', hashOf('two'), '1' as SlotName);
    rig.spool.submit('0', 'a-1');
    rig.spool.submit('1', 'b-1');
    rig.spool.submit('1', 'b-2');
    rig.spool.resetCalls.length = 0;

    await rig.broker.signedFetch('POST', '/reset', { slot: '0' });

    expect(rig.spool.messages.map((m) => m.id)).toEqual(['b-1', 'b-2']);
    // The wrapper's `reset` got the slot and nothing else: no lease id.
    expect(rig.spool.resetCalls).toEqual([['0']]);
  });

  it('runs the wrapper reset once and nothing after it before free', async () => {
    rig = await startRig();
    await occupy('aaaa-first', hashOf('one'));
    rig.events.length = 0;

    await rig.broker.signedFetch('POST', '/reset', { slot: '0' });

    expect(rig.events).toEqual(['wrapper-reset']);
  });

  it('the next lease starts clean: a new lease id and a gate hash the old cookie cannot match', async () => {
    rig = await startRig();
    const a = await occupy('aaaa-first', hashOf('one'));
    const first = await readLease(rig.broker, '0');
    await rig.broker.signedFetch('POST', '/reset', { slot: '0' });
    expect(await readLease(rig.broker, '0')).toBeNull();

    const next = await occupy('cccc-second', hashOf('three'));

    const second = await readLease(rig.broker, '0');
    expect(second!.lease).not.toBe(a.lease);
    expect(second!.hashId).not.toBe(first!.hashId);
    expect(second!.hashId).toBe(hashIdOf(hashOf('three')));
    expect(next.host).not.toBe(a.host);
    // The slot directory now holds the next lease's own files, so only the
    // residues that name the old lease are looked at.
    expect((await residueOf(rig, a)).filter((line) => !line.startsWith('data:'))).toEqual([]);
  });

  it('a slot that held no lease still resets through the wrapper and ends free', async () => {
    rig = await startRig();

    const res = await rig.broker.signedFetch('POST', '/reset', { slot: '3' });

    expect(res.status).toBe(200);
    expect(rig.events).toEqual(['wrapper-reset']);
  });

  describe('a failure part-way never ends free, and the retry finishes the job', () => {
    it('a wrapper reset that fails: access is already revoked, the slot is error, the retry finishes', async () => {
      rig = await startRig();
      const a = await occupy('aaaa-first', hashOf('one'));
      rig.spool.submit(a.slot, 'half-finished-newsletter');
      rig.knobs.failWrapperReset = true;

      const failed = await rig.broker.signedFetch('POST', '/reset', { slot: '0' });

      expect(failed.status).toBe(503);
      expect(await failed.json()).toEqual({ slot: '0', phase: 'error' });
      expect(await readLease(rig.broker, '0')).toBeNull();
      expect(await slotsFileHosts(rig.broker)).toEqual([]);
      expect(rig.spool.messages).toHaveLength(1);
      expect((await readSlotState(rig.broker.stateDir, '0' as SlotName)).phase).toBe('error');

      rig.knobs.failWrapperReset = false;
      const retried = await rig.broker.signedFetch('POST', '/reset', { slot: '0' });

      expect(retried.status).toBe(200);
      expect(await residueOf(rig, a)).toEqual([]);
    });

    it('sabotage: a reset that keeps failing ends error, and the slot is not re-leased', async () => {
      rig = await startRig();
      const a = await occupy('aaaa-first', hashOf('one'));
      rig.spool.submit(a.slot, 'half-finished-newsletter');
      rig.knobs.failWrapperReset = true;

      const failed = await rig.broker.signedFetch('POST', '/reset', { slot: '0' });
      expect(failed.status).toBe(503);
      expect(await failed.json()).toEqual({ slot: '0', phase: 'error' });

      // A new lease must not take a slot whose old mail was never purged.
      const again = await rig.broker.signedFetch('POST', '/reconcile', {
        slot: '0',
        descriptor: lease('0' as SlotName, 'bbbb-second', hashOf('two')),
      });
      expect(again.status).not.toBe(200);
      expect(await readLease(rig.broker, '0')).toBeNull();
      expect((await readSlotState(rig.broker.stateDir, '0' as SlotName)).phase).not.toBe('free');
      expect(rig.spool.messages).toHaveLength(1);
    });

    it('a broker that died mid-reset comes back in error, and the next reset finishes it', async () => {
      rig = await startRig();
      const a = await occupy('aaaa-first', hashOf('one'));
      rig.spool.submit(a.slot, 'half-finished-newsletter');
      // The process died after the state said `resetting`, before the wrapper ran.
      await writeSlotState(rig.broker.stateDir, '0' as SlotName, { phase: 'resetting' });

      await recoverCrashedSlots(
        rig.broker.stateDir,
        ['0'],
        { slotsPath: rig.broker.slotsPath, leaseDir: rig.broker.leaseDir },
        () => undefined,
        {
          drainFlags: { isSet: async () => true, set: async () => undefined },
          ghostReadiness: { isReady: async () => true },
          appPortBase: 9300,
          readyPollTimeoutMs: 10,
        }
      );
      expect(await readLease(rig.broker, '0')).toBeNull();
      expect((await readSlotState(rig.broker.stateDir, '0' as SlotName)).phase).toBe('error');

      expect((await rig.broker.signedFetch('POST', '/reset', { slot: '0' })).status).toBe(200);
      expect(await residueOf(rig, a)).toEqual([]);
    });

    it('a lease record that cannot be read does not hold the reset: the wrapper purges by occupancy, not by lease', async () => {
      rig = await startRig();
      const a = await occupy('aaaa-first', hashOf('one'));
      rig.spool.submit(a.slot, 'half-finished-newsletter');
      await writeFile(join(rig.broker.leaseDir, '0.json'), '{not json');

      const res = await rig.broker.signedFetch('POST', '/reset', { slot: '0' });

      expect(res.status).toBe(200);
      expect(rig.spool.messages).toEqual([]);
      await expect(stat(join(rig.broker.leaseDir, '0.json'))).rejects.toThrow();
    });
  });

  describe('a slot that is frozen and detached is never reset, so it is never recycled', () => {
    it('refuses the reset and leaves the frozen slot exactly as the freeze left it', async () => {
      rig = await startRig();
      const a = await occupy('aaaa-first', hashOf('one'));
      rig.spool.submit(a.slot, 'queued-before-the-freeze');

      const frozen = await rig.broker.signedFetch('POST', '/freeze', { slot: '0' });
      expect(frozen.status).toBe(200);
      expect(await readLease(rig.broker, '0')).toBeNull();
      expect((await readSlotState(rig.broker.stateDir, '0' as SlotName)).evidence).toBe('detached');
      const before = await readFile(join(rig.broker.stateDir, '0.json'), 'utf8');

      const res = await rig.broker.signedFetch('POST', '/reset', { slot: '0' });

      expect(res.status).toBe(409);
      expect(((await res.json()) as { reason?: string }).reason).toBe('held-evidence');
      expect(await readFile(join(rig.broker.stateDir, '0.json'), 'utf8')).toBe(before);
    });

    it('a detached slot stays put even where the wrapper reset would fail: the reset never reaches the wrapper', async () => {
      rig = await startRig();
      await occupy('aaaa-first', hashOf('one'));
      await rig.broker.signedFetch('POST', '/freeze', { slot: '0' });
      const before = await readFile(join(rig.broker.stateDir, '0.json'), 'utf8');
      rig.knobs.failWrapperReset = true;

      const refused = await rig.broker.signedFetch('POST', '/reset', { slot: '0' });

      expect(refused.status).toBe(409);
      expect(((await refused.json()) as { reason?: string }).reason).toBe('held-evidence');
      expect(await readFile(join(rig.broker.stateDir, '0.json'), 'utf8')).toBe(before);
    });
  });

  it('the residue check itself sees a slot directory the wipe left behind', async () => {
    rig = await startRig({ wipeSlotDirectory: false });
    const a = await occupy('aaaa-first', hashOf('one'));

    await rig.broker.signedFetch('POST', '/reset', { slot: '0' });

    expect(await residueOf(rig, a)).toEqual([
      expect.stringContaining('data: slot directory still holds'),
    ]);
  });
});
