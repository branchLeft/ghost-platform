import { sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { readReleaseRecord } from '../src/envelope.ts';
import {
  HOLD_FORMAT,
  HOLD_PREFIX,
  HOLD_SCHEMA,
  checkHold,
  encodeHoldPayload,
  holdObjectKey,
  readConsentHold,
  signHold,
} from '../src/hold.ts';
import { RECORD_PREFIX, recordObjectKey } from '../src/record.ts';
import {
  HOLD,
  HOLD_KEY,
  RECORD,
  RECORD_KEY,
  newKeyPair,
  parseEnvelope,
  render,
  signed,
  signedHoldBy,
} from './helpers.ts';

const keys = newKeyPair();
const trustedKeys = [keys.publicKey];

describe('the consent hold', () => {
  it('is signed and read back as the same hold, found under its own name', () => {
    const result = readConsentHold(signedHoldBy(keys), { trustedKeys, objectKey: HOLD_KEY });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.hold).toEqual(HOLD);
  });

  it('is stored inside the writer key’s folder and never beside a release', () => {
    expect(HOLD_PREFIX).toBe('release-records/v1/consent/');
    expect(HOLD_PREFIX.startsWith(RECORD_PREFIX)).toBe(true);
    expect(holdObjectKey(HOLD)).toBe(HOLD_KEY);
    expect(HOLD_KEY.startsWith(HOLD_PREFIX)).toBe(true);
    expect(RECORD_KEY.startsWith(HOLD_PREFIX)).toBe(false);
    expect(recordObjectKey(RECORD).startsWith(HOLD_PREFIX)).toBe(false);
  });

  it('is never read as a release: the release reader refuses it at the format', () => {
    const result = readReleaseRecord(signedHoldBy(keys), { trustedKeys });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('unknown-format');
  });

  it('refuses a release record: the hold reader refuses it at the format', () => {
    const result = readConsentHold(signed(keys), { trustedKeys });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('unknown-format');
  });

  it('refuses a hold payload wrapped in the release format, even signed for release', () => {
    const envelope = parseEnvelope(signedHoldBy(keys));
    const result = readReleaseRecord(
      render({ ...envelope, format: parseEnvelope(signed(keys)).format }),
      {
        trustedKeys,
      }
    );
    expect(result.ok).toBe(false);
  });

  it('a hold signature is for holds alone: the formats differ', () => {
    expect(HOLD_FORMAT).not.toBe(parseEnvelope(signed(keys)).format);
    expect(parseEnvelope(signedHoldBy(keys)).format).toBe(HOLD_FORMAT);
  });

  it('refuses a tampered payload', () => {
    const envelope = parseEnvelope(signedHoldBy(keys));
    const payload = Buffer.from(envelope.payload, 'base64').toString('utf8');
    const changed = payload.replace('v6.65.0', 'v6.64.0');
    const result = readConsentHold(
      render({ ...envelope, payload: Buffer.from(changed).toString('base64') }),
      { trustedKeys }
    );
    expect(result).toMatchObject({ ok: false, reason: 'bad-signature' });
  });

  it('refuses a key that is not trusted', () => {
    const result = readConsentHold(signedHoldBy(newKeyPair()), { trustedKeys });
    expect(result).toMatchObject({ ok: false, reason: 'unknown-key' });
  });

  it('refuses a hold stored under another name', () => {
    const elsewhere = `${HOLD_PREFIX}v6.66.0-${'f'.repeat(64)}.json`;
    expect(
      readConsentHold(signedHoldBy(keys), { trustedKeys, objectKey: elsewhere })
    ).toMatchObject({ ok: false, reason: 'wrong-name' });
    expect(
      readConsentHold(signedHoldBy(keys), { trustedKeys, objectKey: RECORD_KEY })
    ).toMatchObject({ ok: false, reason: 'wrong-name' });
  });

  it('refuses another spelling of the same hold', () => {
    const pretty = JSON.stringify(JSON.parse(encodeHoldPayload(HOLD).toString('utf8')), null, 2);
    const payload = Buffer.from(pretty, 'utf8');
    // Signed correctly by the key holder, but not in the one canonical spelling.
    const envelope = parseEnvelope(signedHoldBy(keys));
    const message = Buffer.concat([
      Buffer.from(`${HOLD_FORMAT}\n${payload.length}\n`, 'utf8'),
      payload,
    ]);
    const spelled = render({
      ...envelope,
      payload: payload.toString('base64'),
      signature: sign(null, message, keys.privateKey).toString('base64'),
    });
    expect(readConsentHold(spelled, { trustedKeys })).toMatchObject({
      ok: false,
      reason: 'non-canonical',
    });
  });

  it('refuses objects that are not a hold at all, without throwing', () => {
    const envelope = parseEnvelope(signedHoldBy(keys));
    const good = signedHoldBy(keys);
    const cases: Array<[string | Uint8Array, string]> = [
      [Buffer.alloc(70 * 1024, 'x'), 'too-large'],
      ['not json', 'not-json'],
      ['[]', 'bad-envelope'],
      ['{}', 'bad-envelope'],
      [JSON.stringify({ ...envelope, signature: 1 }), 'bad-envelope'],
      [render({ ...envelope, signature: `${envelope.signature}\n` }), 'bad-encoding'],
      [render({ ...envelope, signature: Buffer.alloc(10).toString('base64') }), 'bad-encoding'],
      [good.slice(0, 20), 'not-json'],
    ];
    for (const [input, reason] of cases) {
      expect(readConsentHold(input, { trustedKeys })).toMatchObject({ ok: false, reason });
    }
  });

  it('refuses a signed payload that is not JSON or not a hold', () => {
    const envelope = parseEnvelope(signedHoldBy(keys));
    for (const [text, reason] of [
      ['not json', 'bad-record'],
      ['{"schema":"release-consent-hold/v1"}', 'bad-record'],
    ] as const) {
      const payload = Buffer.from(text, 'utf8');
      const message = Buffer.concat([
        Buffer.from(`${HOLD_FORMAT}\n${payload.length}\n`, 'utf8'),
        payload,
      ]);
      const stored = render({
        ...envelope,
        payload: payload.toString('base64'),
        signature: sign(null, message, keys.privateKey).toString('base64'),
      });
      expect(readConsentHold(stored, { trustedKeys })).toMatchObject({ ok: false, reason });
    }
  });

  it('accepts the bytes as a Uint8Array as well as text', () => {
    expect(readConsentHold(Buffer.from(signedHoldBy(keys)), { trustedKeys }).ok).toBe(true);
  });

  it('refuses to sign what the reader would refuse, or with a key that cannot sign', () => {
    expect(() => signHold({ ...HOLD, fromVersion: 'latest' }, keys.privateKey)).toThrow(
      /fromVersion/
    );
    expect(() => signHold(HOLD, keys.publicKey)).toThrow(/Ed25519 private key/);
  });
});

describe('checkHold', () => {
  const bad = (change: Record<string, unknown>) => checkHold({ ...HOLD, ...change });

  it('accepts exactly a v1 hold', () => {
    expect(checkHold(HOLD)).toEqual({ ok: true, value: HOLD });
    expect(HOLD.schema).toBe(HOLD_SCHEMA);
  });

  it('refuses what is not exactly a v1 hold', () => {
    expect(checkHold(null).ok).toBe(false);
    expect(checkHold([]).ok).toBe(false);
    expect(bad({ extra: 1 }).ok).toBe(false);
    const { heldAt: _gone, ...without } = HOLD;
    expect(checkHold(without).ok).toBe(false);
    expect(bad({ schema: 'release-record/v1' }).ok).toBe(false);
    expect(bad({ ghostVersion: 'latest' }).ok).toBe(false);
    expect(bad({ fromVersion: 'v6' }).ok).toBe(false);
    expect(bad({ images: {} }).ok).toBe(false);
    expect(bad({ images: { 'drain-sidecar': `sha256:${'b'.repeat(64)}` } }).ok).toBe(false);
    expect(bad({ releaseNotesUrl: 'http://example.com' }).ok).toBe(false);
    expect(bad({ heldAt: 'yesterday' }).ok).toBe(false);
    expect(bad({ heldAt: '2026-02-31T10:15:00Z' }).ok).toBe(false);
  });

  it('is spelled one way: fixed key order, images sorted', () => {
    const text = encodeHoldPayload({
      ...HOLD,
      images: {
        'ghost-tenant': HOLD.images['ghost-tenant'] as string,
        a: `sha256:${'c'.repeat(64)}`,
      },
    }).toString('utf8');
    expect(Object.keys(JSON.parse(text))).toEqual([
      'schema',
      'ghostVersion',
      'fromVersion',
      'images',
      'releaseNotesUrl',
      'heldAt',
    ]);
    expect(Object.keys(JSON.parse(text).images)).toEqual(['a', 'ghost-tenant']);
  });
});
