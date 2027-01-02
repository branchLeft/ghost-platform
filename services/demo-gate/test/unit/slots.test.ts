import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hashIdOf, validateSlotName } from '@branchleft/ghost-platform-render-core';
import { generateKeyPair } from '../helpers/invitations.js';
import {
  createLeaseReader,
  createSlotsSource,
  parseSlots,
  SlotsFormatError,
} from '../../src/slots.js';

const HASH =
  '$argon2id$v=19$m=8192,t=1,p=1$c2FsdHNhbHRzYWx0c2FsdA$dGFndGFndGFndGFndGFndGFndGFndGFndGFndGFndGE';
const HASH_ID = hashIdOf(HASH);
const LEASE = '01J9F4Q7ZC3M8V2K6X0R5T1B9D';
const entry = (over: Record<string, unknown> = {}) => ({
  host: 'a1b2.demo.example',
  slot: '0',
  gate: { kind: 'passphrase', argon2idHash: HASH },
  ...over,
});
const file = (...slots: unknown[]) => JSON.stringify({ slots });

describe('parseSlots', () => {
  it('maps each host to its slot and parsed hash', () => {
    const slots = parseSlots(file(entry(), entry({ host: 'c3d4.demo.example', slot: '1' })));
    expect(slots.get('a1b2.demo.example')?.slot).toBe('0');
    expect(slots.get('c3d4.demo.example')?.hash.memoryKiB).toBe(8192);
    expect(slots.size).toBe(2);
  });

  it("carries the raw PHC string's hashId alongside the parsed hash", () => {
    const slots = parseSlots(file(entry()));
    expect(slots.get('a1b2.demo.example')?.hashId).toBe(HASH_ID);
  });

  it('accepts an empty slot list', () => {
    expect(parseSlots(file()).size).toBe(0);
  });

  it.each([
    ['invalid JSON', '{'],
    ['no slots array', '{}'],
    ['a slots value that is not an array', '{"slots":{}}'],
    ['null', 'null'],
  ])('refuses the whole file for %s', (_label, text) => {
    expect(() => parseSlots(text)).toThrow(SlotsFormatError);
  });

  it.each([
    ['a non-object entry', file('x')],
    ['a null entry', file(null)],
    ['an unknown key', file(entry({ extra: 1 }))],
    ['an uppercase host', file(entry({ host: 'A.demo.example' }))],
    ['a single-label host', file(entry({ host: 'localhost' }))],
    ['a host with a port', file(entry({ host: 'a.demo.example:443' }))],
    ['a bad slot', file(entry({ slot: '../0' }))],
    ['an ungated slot', file(entry({ gate: { kind: 'none' } }))],
    ['a gate that is not an object', file(entry({ gate: 'passphrase' }))],
    [
      'a gate with extra keys',
      file(entry({ gate: { kind: 'passphrase', argon2idHash: HASH, p: 1 } })),
    ],
    [
      'a clear-text passphrase',
      file(entry({ gate: { kind: 'passphrase', argon2idHash: 'demo-pass-1234' } })),
    ],
  ])('skips only the entry with %s, and keeps the good one beside it', (_label, bad) => {
    const good = entry({ host: 'good.demo.example', slot: '7' });
    const log: string[] = [];
    const slots = parseSlots(JSON.stringify({ slots: [good, JSON.parse(bad).slots[0]] }), (l) =>
      log.push(l)
    );
    expect([...slots.keys()]).toEqual(['good.demo.example']);
    expect(log).toEqual([expect.stringMatching(/^slots entry 1 skipped: /)]);
  });

  it('refuses both of a duplicate host pair, and keeps an unrelated entry', () => {
    const log: string[] = [];
    const slots = parseSlots(
      file(entry(), entry({ slot: '1' }), entry({ host: 'other.demo.example', slot: '2' })),
      (l) => log.push(l)
    );
    expect([...slots.keys()]).toEqual(['other.demo.example']);
    expect(log).toHaveLength(2);
    expect(log.every((l) => l.includes('host named twice'))).toBe(true);
  });

  it('refuses both of a duplicate slot pair', () => {
    const log: string[] = [];
    const slots = parseSlots(file(entry(), entry({ host: 'x.demo.example' })), (l) => log.push(l));
    expect(slots.size).toBe(0);
    expect(log).toHaveLength(2);
    expect(log.every((l) => l.includes('slot named twice'))).toBe(true);
  });

  it('does not count a skipped entry as a duplicate of a good one', () => {
    const log: string[] = [];
    const slots = parseSlots(
      file(entry({ gate: { kind: 'none' } }), entry({ host: 'c3d4.demo.example' })),
      (l) => log.push(l)
    );
    expect([...slots.keys()]).toEqual(['c3d4.demo.example']);
    expect(log).toEqual(['slots entry 0 skipped: bad gate']);
  });

  it('writes one line per skip, with no name and no hash in it', () => {
    const log: string[] = [];
    parseSlots(
      file(
        entry({
          host: 'secret-name.demo.example',
          gate: { kind: 'passphrase', argon2idHash: 'demo-pass-1234' },
        }),
        entry({ host: 'other-name.demo.example' }),
        entry({ host: 'other-name.demo.example', slot: '3' })
      ),
      (l) => log.push(l)
    );
    expect(log).toHaveLength(3);
    for (const line of log) {
      expect(line).not.toMatch(/secret-name|other-name|demo-pass|argon2id|\$/);
    }
  });
});

describe('files on disk', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'demo-gate-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('re-reads the slots file on every call and reflects a change at once', async () => {
    const path = join(dir, 'slots.json');
    writeFileSync(path, file(entry()));
    const source = createSlotsSource(path);
    const first = await source();
    expect(await source()).toBe(first);
    writeFileSync(path, file(entry({ host: 'new.demo.example' })));
    expect((await source()).has('new.demo.example')).toBe(true);
    expect((await source()).has('a1b2.demo.example')).toBe(false);
  });

  it('throws on a slots file that turned malformed or too large', async () => {
    const path = join(dir, 'slots.json');
    writeFileSync(path, file(entry()));
    const source = createSlotsSource(path);
    await source();
    writeFileSync(path, '{');
    await expect(source()).rejects.toThrow(SlotsFormatError);
    writeFileSync(path, ' '.repeat(256 * 1024 + 1));
    await expect(source()).rejects.toThrow(/too large/);
  });

  it('reads a slots file that does not exist as naming no host', async () => {
    const source = createSlotsSource(join(dir, 'missing.json'));
    expect((await source()).size).toBe(0);
  });

  it('logs a skipped entry once per file version, not on every read', async () => {
    const path = join(dir, 'slots.json');
    writeFileSync(
      path,
      file(
        entry({ host: 'a.demo.example' }),
        entry({ host: 'b.demo.example', slot: '4' }),
        entry({ host: 'bad.demo.example', slot: '5', gate: 'x' })
      )
    );
    const log: string[] = [];
    const source = createSlotsSource(path, (l) => log.push(l));
    expect((await source()).size).toBe(2);
    await source();
    expect(log).toEqual(['slots entry 2 skipped: bad gate']);
  });

  it('throws on a missing, malformed, misplaced or symlinked record', async () => {
    const read = createLeaseReader(dir);
    await expect(read(validateSlotName('0'))).rejects.toThrow();
    writeFileSync(join(dir, '0.json'), 'nope');
    await expect(read(validateSlotName('0'))).rejects.toThrow();
    writeFileSync(
      join(dir, '1.json'),
      JSON.stringify({ slot: '0', lease: LEASE, hashId: HASH_ID })
    );
    await expect(read(validateSlotName('1'))).rejects.toThrow(/names slot/);
    writeFileSync(
      join(dir, 'real.json'),
      JSON.stringify({ slot: '2', lease: LEASE, hashId: HASH_ID })
    );
    symlinkSync(join(dir, 'real.json'), join(dir, '2.json'));
    await expect(read(validateSlotName('2'))).rejects.toThrow();
  });

  it('throws on a lease record missing hashId (an old-shape record the broker must never write)', async () => {
    writeFileSync(join(dir, '0.json'), JSON.stringify({ slot: '0', lease: LEASE }));
    await expect(createLeaseReader(dir)(validateSlotName('0'))).rejects.toThrow(/hashId/);
  });
});

describe('the arrival key on an entry', () => {
  const HOST_A = 'a1b2.demo.example';
  const HOST_B = 'c3d4.demo.example';

  it('gives the host its own arrival key, read as an Ed25519 key', () => {
    const { publicKeyBase64 } = generateKeyPair();
    const gated = parseSlots(file(entry({ arrivalPublicKey: publicKeyBase64 }))).get(HOST_A);
    expect(gated?.arrivalKey?.asymmetricKeyType).toBe('ed25519');
    expect(gated?.arrivalKey?.export({ format: 'der', type: 'spki' }).toString('base64')).toBe(
      publicKeyBase64
    );
  });

  it('gives an entry with no key no arrival key, and keeps its passphrase', () => {
    const gated = parseSlots(file(entry())).get(HOST_A);
    expect(gated?.arrivalKey).toBeUndefined();
    expect(gated?.hash.memoryKiB).toBe(8192);
  });

  it('keeps an entry whose key cannot be read, with no arrival key, and refuses nothing else', () => {
    const slots = parseSlots(
      file(entry({ arrivalPublicKey: 'nonsense!' }), entry({ host: HOST_B, slot: '1' }))
    );
    expect(slots.get(HOST_A)?.arrivalKey).toBeUndefined();
    expect(slots.get(HOST_A)?.hash.memoryKiB).toBe(8192);
    expect(slots.get(HOST_B)?.slot).toBe('1');
  });

  it('keeps each host on its own key when two demos share one file', () => {
    const first = generateKeyPair().publicKeyBase64;
    const second = generateKeyPair().publicKeyBase64;
    const slots = parseSlots(
      file(
        entry({ arrivalPublicKey: first }),
        entry({ host: HOST_B, slot: '1', arrivalPublicKey: second })
      )
    );
    const der = (host: string) =>
      slots.get(host)?.arrivalKey?.export({ format: 'der', type: 'spki' }).toString('base64');
    expect(der(HOST_A)).toBe(first);
    expect(der(HOST_B)).toBe(second);
  });
});
