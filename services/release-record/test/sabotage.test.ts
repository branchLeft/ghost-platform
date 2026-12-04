/**
 * Sabotage pairs for the reader's refusals. Each breaks one real line of
 * `src/` in a throwaway copy, asserts the refusal FAILS on that copy (the bad
 * record is accepted: red), then asserts it HOLDS on the real module (green).
 * A refusal that held on both would prove nothing about the line.
 */
import { afterAll, describe, expect, it } from 'vitest';
import * as realEnvelope from '../src/envelope.ts';
import * as realRecord from '../src/record.ts';
import {
  RECORD,
  RECORD_KEY,
  TENANT_DIGEST,
  newKeyPair,
  parseEnvelope,
  payloadOf,
  render,
  signed,
  signedPayload,
  tamperPayload,
} from './helpers.ts';
import { cleanupSabotageTmp, importSabotaged } from './sourceSabotage.ts';
import type { Mutation } from './sourceSabotage.ts';

afterAll(() => {
  cleanupSabotageTmp();
});

type Envelope = Pick<typeof realEnvelope, 'readReleaseRecord'>;
type RecordModule = Pick<typeof realRecord, 'checkRecord'>;

const keys = newKeyPair();
const trustedKeys = [keys.publicKey];

const envelopeWith = (...mutations: Mutation[]) =>
  importSabotaged<Envelope>('envelope.ts', mutations);
const recordWith = (...mutations: Mutation[]) =>
  importSabotaged<RecordModule>('record.ts', mutations);

/** Red on the sabotaged copy, green on the real module. */
async function envelopePair(
  mutation: Mutation,
  refused: (mod: Envelope) => boolean
): Promise<void> {
  expect(refused(await envelopeWith(mutation))).toBe(false);
  expect(refused(realEnvelope)).toBe(true);
}

async function recordPair(
  mutation: Mutation,
  refused: (mod: RecordModule) => boolean
): Promise<void> {
  expect(refused(await recordWith(mutation))).toBe(false);
  expect(refused(realRecord)).toBe(true);
}

/** True only for a clean refusal: a reader that throws, or accepts, has not refused. */
const rejects = (mod: Envelope, text: string, objectKey?: string): boolean => {
  try {
    return !mod.readReleaseRecord(text, {
      trustedKeys,
      ...(objectKey === undefined ? {} : { objectKey }),
    }).ok;
  } catch {
    return false;
  }
};

describe('the reader: source-mutation sabotage', () => {
  it('a tampered record is refused only because the signature is checked', async () => {
    const tampered = tamperPayload(signed(keys), (p) =>
      p.replace(TENANT_DIGEST, `sha256:${'c'.repeat(64)}`)
    );
    await envelopePair(
      {
        file: 'envelope.ts',
        find: 'if (!verify(null, signedBytes(payload), trusted, signature)) {',
        replace: 'if (false) {',
      },
      (mod) => rejects(mod, tampered)
    );
  });

  it('a record from a key that is not trusted is refused cleanly only because the key lookup is checked', async () => {
    // Without the lookup check the reader goes on with no key and throws, which
    // is not a refusal: the reader's contract is that bad input never throws.
    const stranger = newKeyPair();
    await envelopePair(
      {
        file: 'envelope.ts',
        find: 'if (trusted === undefined)',
        replace: 'if (false)',
      },
      (mod) => rejects(mod, signed(stranger))
    );
  });

  it('a stranger who names a trusted key id is refused only because the signature is checked', async () => {
    const forged = parseEnvelope(signed(newKeyPair()));
    const claimsTrusted = render({ ...forged, keyId: realEnvelope.keyId(keys.publicKey) });
    await envelopePair(
      {
        file: 'envelope.ts',
        find: 'if (!verify(null, signedBytes(payload), trusted, signature)) {',
        replace: 'if (false) {',
      },
      (mod) => rejects(mod, claimsTrusted)
    );
  });

  it('a record found under another record’s name is refused only because the name is checked', async () => {
    const elsewhere = `release-records/v1/v6.66.0-${'f'.repeat(64)}.json`;
    await envelopePair(
      {
        file: 'envelope.ts',
        find: 'if (options.objectKey !== undefined && options.objectKey !== recordObjectKey(checked.value)) {',
        replace: 'if (false) {',
      },
      (mod) => rejects(mod, signed(keys), elsewhere)
    );
    expect(rejects(realEnvelope, signed(keys), RECORD_KEY)).toBe(false);
  });

  it('another spelling of a signed record is refused only because the payload must be canonical', async () => {
    const padded = signedPayload(
      keys,
      JSON.stringify(JSON.parse(payloadOf(signed(keys))), null, 2)
    );
    await envelopePair(
      {
        file: 'envelope.ts',
        find: 'if (!encodePayload(checked.value).equals(payload)) {',
        replace: 'if (false) {',
      },
      (mod) => rejects(mod, padded)
    );
  });

  it('base64 with a trailing newline is refused only because the encoding must round-trip', async () => {
    const envelope = parseEnvelope(signed(keys));
    const spelled = render({ ...envelope, signature: `${envelope.signature}\n` });
    await envelopePair(
      {
        file: 'envelope.ts',
        find: "return bytes.toString('base64') === text ? bytes : undefined;",
        replace: 'return bytes;',
      },
      (mod) => rejects(mod, spelled)
    );
  });

  it('a signature of the wrong length is refused only because the length is checked', async () => {
    const envelope = parseEnvelope(signed(keys));
    const short = render({ ...envelope, signature: Buffer.alloc(10).toString('base64') });
    // Without the length check the signature still fails to verify, so break both lines.
    const both: Mutation[] = [
      { file: 'envelope.ts', find: 'signature.length !== SIGNATURE_BYTES', replace: 'false' },
      {
        file: 'envelope.ts',
        find: 'if (!verify(null, signedBytes(payload), trusted, signature)) {',
        replace: 'if (false) {',
      },
    ];
    expect(rejects(await envelopeWith(...both), short)).toBe(false);
    expect(rejects(realEnvelope, short)).toBe(true);
  });

  it('a record with a field this version does not know is refused only because the fields are fixed', async () => {
    await recordPair(
      {
        file: 'record.ts',
        find: 'if (keys.length !== RECORD_KEYS.length || keys.some((key, i) => key !== RECORD_KEYS[i])) {',
        replace: 'if (false) {',
      },
      (mod) => !mod.checkRecord({ ...RECORD, extra: 1 }).ok
    );
  });

  it('a digest by tag is refused only because the digest shape is checked', async () => {
    await recordPair(
      { file: 'record.ts', find: '!DIGEST.test(digest)', replace: 'false' },
      (mod) => !mod.checkRecord({ ...RECORD, images: { 'ghost-tenant': 'latest' } }).ok
    );
  });

  it('a record with no tenant image is refused only because the tenant image is required', async () => {
    await recordPair(
      { file: 'record.ts', find: 'if (!(TENANT_IMAGE in images))', replace: 'if (false)' },
      (mod) =>
        !mod.checkRecord({ ...RECORD, images: { 'drain-sidecar': `sha256:${'b'.repeat(64)}` } }).ok
    );
  });

  it('a plain-http release notes link is refused only because https is required', async () => {
    await recordPair(
      {
        file: 'record.ts',
        find: "url.protocol !== 'https:' || url.hostname === ''",
        replace: "url.hostname === ''",
      },
      (mod) => !mod.checkRecord({ ...RECORD, releaseNotesUrl: 'http://example.test/notes' }).ok
    );
  });
});
