import { createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { ENVELOPE_FORMAT, keyId, signRecord } from '../src/envelope.ts';
import { HOLD_SCHEMA, signHold } from '../src/hold.ts';
import type { ReleaseHold } from '../src/hold.ts';
import { RECORD_SCHEMA } from '../src/record.ts';
import type { ReleaseRecord } from '../src/record.ts';

export interface KeyPair {
  readonly privateKey: KeyObject;
  readonly publicKey: KeyObject;
}

export function newKeyPair(): KeyPair {
  const { privateKey } = generateKeyPairSync('ed25519');
  return { privateKey, publicKey: createPublicKey(privateKey) };
}

export const TENANT_DIGEST = `sha256:${'a'.repeat(64)}`;

export const RECORD: ReleaseRecord = {
  schema: RECORD_SCHEMA,
  ghostVersion: 'v6.66.0',
  images: {
    'ghost-tenant': TENANT_DIGEST,
    'drain-sidecar': `sha256:${'b'.repeat(64)}`,
  },
  releaseNotesUrl: 'https://github.com/TryGhost/Ghost/releases/tag/v6.66.0',
  acceptedAt: '2026-12-03T10:15:00Z',
};

export const RECORD_KEY = `release-records/v1/v6.66.0-${'a'.repeat(64)}.json`;

export interface Envelope {
  format: string;
  keyId: string;
  payload: string;
  signature: string;
}

export function parseEnvelope(text: string): Envelope {
  return JSON.parse(text) as Envelope;
}

export function render(envelope: Envelope): string {
  return `${JSON.stringify(envelope)}\n`;
}

/** The record, signed the way the writer signs it. */
export function signed(keys: KeyPair, record: ReleaseRecord = RECORD): string {
  return signRecord(record, keys.privateKey);
}

/** The payload bytes of a signed envelope, decoded. */
export function payloadOf(text: string): string {
  return Buffer.from(parseEnvelope(text).payload, 'base64').toString('utf8');
}

/**
 * An envelope for arbitrary payload text, signed correctly by `keys` as the
 * writer would sign those bytes. For testing what the reader does with a
 * payload the writer would never have produced but a key holder could.
 */
export function signedPayload(keys: KeyPair, payloadText: string): string {
  const payload = Buffer.from(payloadText, 'utf8');
  const message = Buffer.concat([
    Buffer.from(`${ENVELOPE_FORMAT}\n${payload.length}\n`, 'utf8'),
    payload,
  ]);
  return render({
    format: ENVELOPE_FORMAT,
    keyId: keyId(keys.publicKey),
    payload: payload.toString('base64'),
    signature: sign(null, message, keys.privateKey).toString('base64'),
  });
}

/** Changes the payload's text and leaves the signature as it was: the tamper an attacker with only write access can make. */
export function tamperPayload(text: string, change: (payload: string) => string): string {
  const envelope = parseEnvelope(text);
  const changed = change(Buffer.from(envelope.payload, 'base64').toString('utf8'));
  return render({ ...envelope, payload: Buffer.from(changed, 'utf8').toString('base64') });
}

export const HOLD: ReleaseHold = {
  schema: HOLD_SCHEMA,
  ghostVersion: 'v6.66.0',
  fromVersion: 'v6.65.0',
  images: { 'ghost-tenant': TENANT_DIGEST },
  releaseNotesUrl: 'https://github.com/TryGhost/Ghost/releases/tag/v6.66.0',
  heldAt: '2026-12-03T10:15:00Z',
};

export const HOLD_KEY = `release-records/v1/consent/v6.66.0-${'a'.repeat(64)}.json`;

/** The hold, signed the way the writer signs it. */
export function signedHoldBy(keys: KeyPair, hold: ReleaseHold = HOLD): string {
  return signHold(hold, keys.privateKey);
}
