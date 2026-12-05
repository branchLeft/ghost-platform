import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LEDGER_BODY_NAME,
  LEDGER_MAX_VALIDITY_MS,
  LEDGER_NAMESPACE,
  LEDGER_PRINCIPAL,
  LEDGER_SIGNATURE_NAME,
  LedgerRefusedError,
  createLedgerPublisher,
  isLedgerSignature,
  renderLedgerBody,
  signLedgerBody,
} from '../../src/promotionLedger.js';
import type { LedgerContent } from '../../src/promotionLedger.js';
import { sshPublicKeyLine } from '../../src/sshSignature.js';
import {
  ENTRIES,
  IMAGE_A,
  IMAGE_B,
  NOW,
  makeDir,
  makeKeys,
  recordingSink,
  removeDirs,
} from './helpers/ledgerFixtures.js';
import { HOST_NAMESPACE, HOST_PRINCIPAL, hostVerifies, makeScratch } from './helpers/sshKeygen.js';

/** The first seq on a fresh seq file: the clock in whole seconds. */
const FIRST = Math.floor(NOW.getTime() / 1000);

const dirs: string[] = [];
afterEach(async () => {
  await removeDirs(dirs);
});

const content = (over: Partial<LedgerContent> = {}): LedgerContent => ({
  seq: 7,
  issued: NOW,
  expires: new Date(NOW.getTime() + 3_600_000),
  entries: ENTRIES,
  ...over,
});

function refusalOf(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    if (error instanceof LedgerRefusedError) return error.code;
    throw error;
  }
  return 'accepted';
}

async function refusalOfAsync(action: () => Promise<unknown>): Promise<string> {
  try {
    await action();
  } catch (error) {
    if (error instanceof LedgerRefusedError) return error.code;
    throw error;
  }
  return 'accepted';
}

describe('the names the host reads', () => {
  it("are the host applier's own", () => {
    // branchleft_promote.py: NAMESPACE and SIGNER_IDENTITY. A change here without the host is a ledger no host accepts.
    expect(LEDGER_NAMESPACE).toBe('branchleft-promotion-ledger');
    expect(LEDGER_PRINCIPAL).toBe('ring-controller');
    expect(LEDGER_NAMESPACE).toBe(HOST_NAMESPACE);
    expect(LEDGER_PRINCIPAL).toBe(HOST_PRINCIPAL);
  });
});

describe('renderLedgerBody', () => {
  it('writes the host schema exactly: fixed key order, whole seconds, entries by uid', () => {
    expect(renderLedgerBody(content())).toBe(
      '{"v":1,"seq":7,"issued":"2026-12-05T03:00:00Z","expires":"2026-12-05T04:00:00Z","entries":[' +
        `{"uid":30001,"image":"${IMAGE_B}","version":"6.2.1"},` +
        `{"uid":30999,"image":"${IMAGE_A}","version":"1.4.0"}]}`
    );
  });

  it('writes an empty ledger for an empty fleet', () => {
    expect(renderLedgerBody(content({ entries: [] }))).toContain('"entries":[]');
  });

  it('accepts a window of exactly 36 hours', () => {
    const expires = new Date(NOW.getTime() + LEDGER_MAX_VALIDITY_MS);
    expect(refusalOf(() => renderLedgerBody(content({ expires })))).toBe('accepted');
  });

  it.each([
    [
      'a window over 36 hours',
      { expires: new Date(NOW.getTime() + LEDGER_MAX_VALIDITY_MS + 1000) },
      'bad-window',
    ],
    ['expires not after issued', { expires: NOW }, 'bad-window'],
    ['an invalid time', { issued: new Date(Number.NaN) }, 'bad-window'],
    ['a seq of zero', { seq: 0 }, 'bad-seq'],
    ['a fractional seq', { seq: 1.5 }, 'bad-seq'],
    [
      'a uid below the range',
      { entries: [{ uid: 29999, image: IMAGE_A, version: '1.0.0' }] },
      'bad-uid',
    ],
    [
      'a uid above the range',
      { entries: [{ uid: 31000, image: IMAGE_A, version: '1.0.0' }] },
      'bad-uid',
    ],
    [
      'a repeated uid',
      {
        entries: [
          { uid: 30001, image: IMAGE_A, version: '1.0.0' },
          { uid: 30001, image: IMAGE_B, version: '1.0.0' },
        ],
      },
      'duplicate-uid',
    ],
    [
      'an image with a tag',
      {
        entries: [
          { uid: 30001, image: `ghcr.io/x/y:latest@sha256:${'a'.repeat(64)}`, version: '1.0.0' },
        ],
      },
      'bad-image',
    ],
    [
      'an image with a registry port',
      {
        entries: [{ uid: 30001, image: `host:5000/y@sha256:${'a'.repeat(64)}`, version: '1.0.0' }],
      },
      'bad-image',
    ],
    [
      'an image with no digest',
      { entries: [{ uid: 30001, image: 'ghcr.io/x/y', version: '1.0.0' }] },
      'bad-image',
    ],
    [
      'an upper-case digest',
      { entries: [{ uid: 30001, image: `y@sha256:${'A'.repeat(64)}`, version: '1.0.0' }] },
      'bad-image',
    ],
    [
      'a two-part version',
      { entries: [{ uid: 30001, image: IMAGE_A, version: '1.0' }] },
      'bad-version',
    ],
    [
      'a version with a suffix',
      { entries: [{ uid: 30001, image: IMAGE_A, version: '1.0.0-rc1' }] },
      'bad-version',
    ],
  ] as const)('refuses %s', (_name, over, code) => {
    expect(refusalOf(() => renderLedgerBody(content(over as Partial<LedgerContent>)))).toBe(code);
  });
});

describe('signLedgerBody', () => {
  it('is a signature the real ssh-keygen accepts with the host arguments, and only for that body and key', () => {
    const keys = makeKeys();
    const body = renderLedgerBody(content());
    const signature = signLedgerBody(body, keys.privateKey);
    const keyLine = sshPublicKeyLine(keys.publicKey);
    expect(hostVerifies(makeScratch(), { body, signature, keyLine })).toBe(true);
    expect(hostVerifies(makeScratch(), { body: `${body}\n`, signature, keyLine })).toBe(false);
    expect(
      hostVerifies(makeScratch(), {
        body,
        signature,
        keyLine: sshPublicKeyLine(makeKeys().publicKey),
      })
    ).toBe(false);
    expect(isLedgerSignature(body, signature, keys.publicKey)).toBe(true);
    expect(isLedgerSignature(`${body}\n`, signature, keys.publicKey)).toBe(false);
  });
});

describe('the publisher', () => {
  async function setup(failOnPut?: number) {
    const dir = await makeDir(dirs);
    const keys = makeKeys();
    const sink = recordingSink(failOnPut);
    const seqPath = join(dir, 'ledger-seq.json');
    const publisher = createLedgerPublisher({
      seqPath,
      privateKey: keys.privateKey,
      publicKey: keys.publicKey,
      sink,
      now: () => NOW,
    });
    return { dir, keys, sink, seqPath, publisher };
  }

  it('writes the body, then its signature, and the pair passes the real ssh-keygen', async () => {
    const { keys, sink, publisher } = await setup();
    const published = await publisher.publish(ENTRIES);
    expect(sink.puts.map((put) => put.name)).toEqual([LEDGER_BODY_NAME, LEDGER_SIGNATURE_NAME]);
    const [body, signature] = sink.puts.map((put) => put.text) as [string, string];
    expect(
      hostVerifies(makeScratch(), { body, signature, keyLine: sshPublicKeyLine(keys.publicKey) })
    ).toBe(true);
    expect(JSON.parse(body)).toMatchObject({ v: 1, seq: FIRST, issued: '2026-12-05T03:00:00Z' });
    expect(published).toMatchObject({
      seq: FIRST,
      issued: '2026-12-05T03:00:00Z',
      expires: '2026-12-06T15:00:00Z',
    });
    expect(published.bodySha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('counts up across publishes and across a restart', async () => {
    const { keys, sink, seqPath, publisher } = await setup();
    await publisher.publish(ENTRIES);
    await publisher.publish(ENTRIES);
    const restarted = createLedgerPublisher({
      seqPath,
      privateKey: keys.privateKey,
      publicKey: keys.publicKey,
      sink,
      now: () => NOW,
    });
    const third = await restarted.publish(ENTRIES);
    expect(third.seq).toBe(FIRST + 2);
    expect(await readFile(seqPath, 'utf8')).toBe(`{"seq":${FIRST + 2}}\n`);
  });

  it('never reuses a seq after an upload failed', async () => {
    const { sink, publisher } = await setup(2); // the body goes up, the signature fails
    expect(await refusalOfAsync(() => publisher.publish(ENTRIES))).toBe('upload-failed');
    expect(sink.puts.map((put) => put.name)).toEqual([LEDGER_BODY_NAME]);
    const next = await publisher.publish(ENTRIES);
    expect(next.seq).toBe(FIRST + 1);
  });

  it('after the seq file is lost the next seq is still above any the clock allowed before', async () => {
    const { keys, sink, seqPath, publisher } = await setup();
    const before = await publisher.publish(ENTRIES);
    await rm(seqPath);
    const later = new Date(NOW.getTime() + 60_000);
    const restarted = createLedgerPublisher({
      seqPath,
      privateKey: keys.privateKey,
      publicKey: keys.publicKey,
      sink,
      now: () => later,
    });
    const after = await restarted.publish(ENTRIES);
    expect(after.seq).toBeGreaterThan(before.seq);
    expect(after.seq).toBe(Math.floor(later.getTime() / 1000));
  });

  it('refuses a seq state it cannot read, uploading nothing', async () => {
    const { sink, seqPath, publisher } = await setup();
    await writeFile(seqPath, '{"seq":"two"}\n');
    expect(await refusalOfAsync(() => publisher.publish(ENTRIES))).toBe('seq-state-malformed');
    await writeFile(seqPath, '{"seq": 2}\n');
    expect(await refusalOfAsync(() => publisher.publish(ENTRIES))).toBe('seq-state-malformed');
    expect(sink.puts).toEqual([]);
  });

  it('refuses an entry the host would refuse, uploading nothing and keeping the seq', async () => {
    const { sink, seqPath, publisher } = await setup();
    const bad = [{ uid: 5, image: IMAGE_A, version: '1.0.0' }];
    expect(await refusalOfAsync(() => publisher.publish(bad))).toBe('bad-uid');
    expect(sink.puts).toEqual([]);
    await expect(readFile(seqPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses to publish when its signature does not verify against the committed public key', async () => {
    const dir = await makeDir(dirs);
    const signer = makeKeys();
    const committed = makeKeys(); // a different key than the one that signs
    const sink = recordingSink();
    const publisher = createLedgerPublisher({
      seqPath: join(dir, 'ledger-seq.json'),
      privateKey: signer.privateKey,
      publicKey: committed.publicKey,
      sink,
      now: () => NOW,
    });
    expect(await refusalOfAsync(() => publisher.publish(ENTRIES))).toBe('signature-did-not-verify');
    expect(sink.puts).toEqual([]);
  });

  it('refuses keys that are not an Ed25519 private and public pair', async () => {
    const dir = await makeDir(dirs);
    const keys = makeKeys();
    const options = {
      seqPath: join(dir, 'x.json'),
      sink: recordingSink(),
      now: () => NOW,
    };
    expect(
      refusalOf(() =>
        createLedgerPublisher({
          ...options,
          privateKey: keys.publicKey,
          publicKey: keys.privateKey,
        })
      )
    ).toBe('bad-key');
  });

  it('serialises two publishes started together', async () => {
    const { sink, publisher } = await setup();
    const [a, b] = await Promise.all([publisher.publish(ENTRIES), publisher.publish(ENTRIES)]);
    expect([a.seq, b.seq]).toEqual([FIRST, FIRST + 1]);
    expect(sink.puts.map((put) => put.name)).toEqual([
      LEDGER_BODY_NAME,
      LEDGER_SIGNATURE_NAME,
      LEDGER_BODY_NAME,
      LEDGER_SIGNATURE_NAME,
    ]);
  });
});
