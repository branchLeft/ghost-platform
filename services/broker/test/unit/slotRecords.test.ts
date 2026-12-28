import { readFile, writeFile } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';
import type { AbsoluteUrl, SlotName } from '@branchleft/ghost-platform-render-core';
import { makeTempDir } from '../../src/atomicFile.js';
import { publishSlotRecords, SLOT_RECORDS_FILE } from '../../src/slotRecords.js';
import { readSlotState, writeSlotState } from '../../src/stateStore.js';
import { descriptorForSlot } from '../helpers/fixtures.js';
import { startTestBroker, type TestBroker } from '../helpers/testBroker.js';

/** The test broker's app port base; slot 1's colour a is 9302, colour b 9303. */
const APP_PORT_BASE = 9300;
const PORT_1_A = APP_PORT_BASE + 2;
const PORT_1_B = APP_PORT_BASE + 3;

const D1 = '6f1c2a9e-3b4d-4e8f-9a0b-1c2d3e4f5a6b';
const D2 = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const HOST_1 = 'k7m-vale-bright.demo-domain.example.test';
const HOST_2 = 'demo-second.demo-domain.example.test';
/** A rotated argon2id hash, so a second descriptor on the same slot is not refused as unrotated. */
const ROTATED_HASH = '$argon2id$v=19$m=65536,t=3,p=4$c2FsdDM$dmlzaXRvcjI';
const ROTATED_HASH_2 = '$argon2id$v=19$m=65536,t=3,p=4$c2FsdDQ$dmlzaXRvcjM';

interface RecordEntry {
  demo_id?: string;
  port: number;
  hostname: string;
  colour: string;
  updated_at: string;
}

function recordsPath(broker: TestBroker): string {
  return `${broker.stateDir}/records/${SLOT_RECORDS_FILE}`;
}

async function readRecords(broker: TestBroker): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(recordsPath(broker), 'utf8')) as Record<string, unknown>;
}

async function reconcile(
  broker: TestBroker,
  slot: string,
  body: { demoId?: string; overrides?: Parameters<typeof descriptorForSlot>[1] } = {}
): Promise<void> {
  const res = await broker.signedFetch('POST', '/reconcile', {
    slot,
    descriptor: descriptorForSlot(slot as SlotName, body.overrides ?? {}),
    ...(body.demoId === undefined ? {} : { demoId: body.demoId }),
  });
  if (res.status !== 200) throw new Error(`reconcile ${slot}: ${res.status} ${await res.text()}`);
}

/** A second descriptor for the same host: the same tenancy, with a rotated gate hash, so the slot swaps colour. */
async function sameHostSwap(broker: TestBroker, demoId: string): Promise<void> {
  await reconcile(broker, '1', {
    demoId,
    overrides: { gate: { kind: 'passphrase', argon2idHash: ROTATED_HASH } },
  });
}

describe('slot records (the file the export reads)', () => {
  let broker: TestBroker | undefined;

  afterEach(async () => {
    await broker?.close();
    broker = undefined;
  });

  it('writes version 1 and one entry per running slot: demo, live port, hostname, colour, time', async () => {
    broker = await startTestBroker();
    await reconcile(broker, '1', { demoId: D1 });

    const doc = await readRecords(broker);
    expect(doc.version).toBe(1);
    const entry = doc['demo-1'] as RecordEntry;
    expect(entry).toEqual({
      demo_id: D1,
      port: PORT_1_A,
      hostname: HOST_1,
      colour: 'a',
      updated_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/),
    });
    expect(Object.keys(doc).sort()).toEqual(['demo-1', 'version']);
  });

  it('a slot whose customer changed: the old demo is gone, and a reconcile with no demoId has no demo_id', async () => {
    broker = await startTestBroker();
    await reconcile(broker, '1', { demoId: D1 });
    expect(((await readRecords(broker))['demo-1'] as RecordEntry).demo_id).toBe(D1);

    expect((await broker.signedFetch('POST', '/reset', { slot: '1' })).status).toBe(200);
    expect(await readRecords(broker)).toEqual({ version: 1 });

    await reconcile(broker, '1', {
      demoId: D2,
      overrides: {
        hostname: { kind: 'ours', sub: 'demo-second', gated: true },
        siteUrl: 'https://demo-second.demo-domain.example.test' as AbsoluteUrl,
        gate: { kind: 'passphrase', argon2idHash: ROTATED_HASH },
      },
    });
    const second = (await readRecords(broker))['demo-1'] as RecordEntry;
    expect(second.demo_id).toBe(D2);
    expect(second.hostname).toBe(HOST_2);

    expect((await broker.signedFetch('POST', '/reset', { slot: '1' })).status).toBe(200);
    await reconcile(broker, '1', {
      overrides: {
        hostname: { kind: 'ours', sub: 'demo-third', gated: true },
        siteUrl: 'https://demo-third.demo-domain.example.test' as AbsoluteUrl,
        gate: { kind: 'passphrase', argon2idHash: ROTATED_HASH_2 },
      },
    });
    const none = (await readRecords(broker))['demo-1'] as RecordEntry;
    expect(none).not.toHaveProperty('demo_id');
  });

  it('a same-host reconcile naming another demo is refused, not swapped onto the record', async () => {
    broker = await startTestBroker();
    await reconcile(broker, '1', { demoId: D1 });
    const res = await broker.signedFetch('POST', '/reconcile', {
      slot: '1',
      descriptor: descriptorForSlot('1' as SlotName, {
        gate: { kind: 'passphrase', argon2idHash: ROTATED_HASH },
      }),
      demoId: D2,
    });
    expect(res.status).toBe(409);
    expect(((await readRecords(broker))['demo-1'] as RecordEntry).demo_id).toBe(D1);
  });

  it('two running colours: the record names the live colour only, once per slot', async () => {
    broker = await startTestBroker();
    await reconcile(broker, '1', { demoId: D1 });
    await sameHostSwap(broker, D1);

    const doc = await readRecords(broker);
    expect(Object.keys(doc).filter((k) => k.startsWith('demo-1'))).toEqual(['demo-1']);
    expect(doc['demo-1']).toEqual({
      demo_id: D1,
      port: PORT_1_B,
      hostname: HOST_1,
      colour: 'b',
      updated_at: expect.any(String),
    });
  });

  it('a crash between the swap and its record write: a rebuild from state gives the swapped record', async () => {
    broker = await startTestBroker();
    await reconcile(broker, '1', { demoId: D1 });
    const before = await readFile(recordsPath(broker), 'utf8');
    await sameHostSwap(broker, D1);
    // The crash: the swap's state reached disk and the record write did not.
    await writeFile(recordsPath(broker), before);
    expect(((await readRecords(broker))['demo-1'] as RecordEntry).colour).toBe('a');

    // The start-up rebuild reads the broker's own state, not the stale file.
    await publishSlotRecords({
      stateDir: broker.stateDir,
      recordsDir: `${broker.stateDir}/records`,
      slotLiterals: ['0', '1', '2', '3', '4', '5', '6'],
      appPortBase: APP_PORT_BASE,
      freshColour: 'a',
      now: () => new Date('2026-12-20T10:00:00Z'),
    });
    const rebuilt = (await readRecords(broker))['demo-1'] as RecordEntry;
    expect(rebuilt).toMatchObject({ demo_id: D1, port: PORT_1_B, colour: 'b', hostname: HOST_1 });
  });

  it('a repeated reconcile of the same demo keeps the time it was first written', async () => {
    broker = await startTestBroker();
    await reconcile(broker, '1', { demoId: D1 });
    const first = ((await readRecords(broker))['demo-1'] as RecordEntry).updated_at;
    await publishSlotRecords({
      stateDir: broker.stateDir,
      recordsDir: `${broker.stateDir}/records`,
      slotLiterals: ['1'],
      appPortBase: APP_PORT_BASE,
      freshColour: 'a',
      now: () => new Date('2030-01-01T00:00:00Z'),
    });
    expect(((await readRecords(broker))['demo-1'] as RecordEntry).updated_at).toBe(first);
  });
});

describe('a demo id is stored once and then kept (reviewer findings on #1551)', () => {
  let broker: TestBroker | undefined;

  afterEach(async () => {
    await broker?.close();
    broker = undefined;
  });

  const ROTATED = { gate: { kind: 'passphrase' as const, argon2idHash: ROTATED_HASH } };
  const ROTATED_2 = { gate: { kind: 'passphrase' as const, argon2idHash: ROTATED_HASH_2 } };

  it('an existing demo gets its id at its next reconcile (same descriptor, id now sent)', async () => {
    broker = await startTestBroker();
    await reconcile(broker, '1');
    expect(((await readRecords(broker))['demo-1'] as RecordEntry).demo_id).toBeUndefined();

    await reconcile(broker, '1', { demoId: D1 });
    expect(((await readRecords(broker))['demo-1'] as RecordEntry).demo_id).toBe(D1);
  });

  it('a stored id is kept when a reconcile sends none, on replay and on a swap', async () => {
    broker = await startTestBroker();
    await reconcile(broker, '1', { demoId: D1 });
    await reconcile(broker, '1');
    expect(((await readRecords(broker))['demo-1'] as RecordEntry).demo_id).toBe(D1);

    await reconcile(broker, '1', { overrides: ROTATED });
    const swapped = (await readRecords(broker))['demo-1'] as RecordEntry;
    expect(swapped).toMatchObject({ demo_id: D1, colour: 'b' });
  });

  it('a different id for the same claim is refused, on replay and on a swap; the record keeps the first', async () => {
    broker = await startTestBroker();
    await reconcile(broker, '1', { demoId: D1 });
    const replay = await broker.signedFetch('POST', '/reconcile', {
      slot: '1',
      descriptor: descriptorForSlot('1' as SlotName),
      demoId: D2,
    });
    expect(replay.status).toBe(409);
    const swap = await broker.signedFetch('POST', '/reconcile', {
      slot: '1',
      descriptor: descriptorForSlot('1' as SlotName, ROTATED),
      demoId: D2,
    });
    expect(swap.status).toBe(409);
    expect((await readRecords(broker))['demo-1'] as RecordEntry).toMatchObject({
      demo_id: D1,
      colour: 'a',
    });
  });

  it('an existing demo that is first given its id by a swap keeps it on the new colour', async () => {
    broker = await startTestBroker();
    await reconcile(broker, '1');
    await reconcile(broker, '1', { demoId: D1, overrides: ROTATED });
    expect((await readRecords(broker))['demo-1'] as RecordEntry).toMatchObject({
      demo_id: D1,
      colour: 'b',
    });
  });

  it('a failed record write after a swap: 503, the record names no colour, and the retry writes it', async () => {
    let failNext = false;
    broker = await startTestBroker({
      wrapDeps: (deps) => ({
        ...deps,
        slotRecordWrite: async (path, content) => {
          if (failNext) {
            failNext = false;
            throw new Error('disk full (injected)');
          }
          const { writeFile } = await import('node:fs/promises');
          await writeFile(path, content);
        },
      }),
    });
    await reconcile(broker, '1', { demoId: D1 });

    failNext = true;
    const failed = await broker.signedFetch('POST', '/reconcile', {
      slot: '1',
      descriptor: descriptorForSlot('1' as SlotName, ROTATED),
      demoId: D1,
    });
    expect(failed.status).toBe(503);
    // The swap ran: colour b is live. The record must not name colour a, which is no longer what the slot runs.
    expect((await readRecords(broker))['demo-1']).toBeUndefined();

    // The retry replays the same reconcile and writes the record again.
    const retry = await broker.signedFetch('POST', '/reconcile', {
      slot: '1',
      descriptor: descriptorForSlot('1' as SlotName, ROTATED),
      demoId: D1,
    });
    expect(retry.status).toBe(200);
    expect((await readRecords(broker))['demo-1'] as RecordEntry).toMatchObject({
      demo_id: D1,
      colour: 'b',
      port: PORT_1_B,
    });
  });
});

describe('the slot state keeps the demo with its colour', () => {
  it('a write that omits demoId carries it forward; one that sets it undefined clears it', async () => {
    const dir = await makeTempDir('slot-state-demo-');
    await writeSlotState(dir, '1' as SlotName, {
      phase: 'running',
      colour: 'a',
      demoId: D1,
      hostname: HOST_1,
    });
    await writeSlotState(dir, '1' as SlotName, { phase: 'stopping', colour: 'a' });
    expect(await readSlotState(dir, '1' as SlotName)).toMatchObject({
      demoId: D1,
      hostname: HOST_1,
    });

    await writeSlotState(dir, '1' as SlotName, {
      phase: 'free',
      demoId: undefined,
      hostname: undefined,
    });
    const freed = await readSlotState(dir, '1' as SlotName);
    expect(freed.demoId).toBeUndefined();
    expect(freed.hostname).toBeUndefined();
  });
});
