import { createHash, createPublicKey, sign, verify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { checkRecord, encodePayload, recordObjectKey } from './record.ts';
import type { ReleaseRecord } from './record.ts';

/**
 * The signed envelope, one JSON object stored as one object in the bucket:
 *
 *   { "format", "keyId", "payload", "signature" }
 *
 * `payload` is the record's exact bytes in base64. `signature` is Ed25519 over
 * the format label, the payload length and the payload bytes, so a signature
 * made for another purpose, or for other bytes, never verifies here. `keyId`
 * names the signing key (the SHA-256 of its public key) and is only a hint to
 * pick among the trusted keys; the reader trusts no key because an envelope
 * names it.
 */

export const ENVELOPE_FORMAT = 'branchleft-release-record/v1';

/** A record is a few hundred bytes. Anything past this is not one and is not parsed. */
export const MAX_ENVELOPE_BYTES = 64 * 1024;

const ENVELOPE_KEYS = ['format', 'keyId', 'payload', 'signature'];
export const SIGNATURE_BYTES = 64;

export type RefusalReason =
  | 'too-large'
  | 'not-json'
  | 'bad-envelope'
  | 'unknown-format'
  | 'unknown-key'
  | 'bad-encoding'
  | 'bad-signature'
  | 'bad-record'
  | 'non-canonical'
  | 'wrong-name';

export type ReadResult =
  | { readonly ok: true; readonly record: ReleaseRecord; readonly keyId: string }
  | { readonly ok: false; readonly reason: RefusalReason; readonly detail: string };

export interface ReadOptions {
  /** The public keys a record may be signed by. More than one lets a key be rotated. */
  readonly trustedKeys: readonly KeyObject[];
  /** The object key the bytes were read from. When given, the record must belong under it. */
  readonly objectKey?: string;
}

function refuse(reason: RefusalReason, detail: string): ReadResult {
  return { ok: false, reason, detail };
}

/** The id of a key: the SHA-256 of its public key's DER form, in hex. */
export function keyId(publicKey: KeyObject): string {
  const der = publicKey.export({ type: 'spki', format: 'der' });
  return createHash('sha256').update(der).digest('hex');
}

/** Loads a public key PEM. Refuses anything that is not an Ed25519 public key, a private key included. */
export function loadPublicKey(pem: string): KeyObject {
  if (!/^\s*-----BEGIN PUBLIC KEY-----/.test(pem)) {
    throw new Error('not a public key: expected a PEM that begins BEGIN PUBLIC KEY');
  }
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('not an Ed25519 public key');
  return key;
}

function signedBytes(payload: Buffer): Buffer {
  return Buffer.concat([Buffer.from(`${ENVELOPE_FORMAT}\n${payload.length}\n`, 'utf8'), payload]);
}

/** Base64 that decodes and re-encodes to the same text; the lenient decoder is not trusted alone. */
export function decodeBase64(text: string): Buffer | undefined {
  const bytes = Buffer.from(text, 'base64');
  return bytes.toString('base64') === text ? bytes : undefined;
}

/**
 * Signs a checked record. Returns the envelope text, ready to be stored as the
 * object `recordObjectKey(record)`. Throws for a record that is not valid or a
 * key that is not an Ed25519 private key; the writer never signs what the reader
 * would refuse.
 */
export function signRecord(record: ReleaseRecord, privateKey: KeyObject): string {
  const checked = checkRecord(record);
  if (!checked.ok) throw new Error(`refusing to sign: ${checked.detail}`);
  if (privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('refusing to sign: not an Ed25519 private key');
  }
  const payload = encodePayload(checked.value);
  const signature = sign(null, signedBytes(payload), privateKey);
  const id = keyId(createPublicKey(privateKey));
  const envelope = {
    format: ENVELOPE_FORMAT,
    keyId: id,
    payload: payload.toString('base64'),
    signature: signature.toString('base64'),
  };
  return `${JSON.stringify(envelope)}\n`;
}

/**
 * Reads one stored record and refuses it unless every check holds, in this order:
 * size, JSON, envelope shape, format, key, encoding, signature, then the record
 * inside, then that the payload is the record's one canonical spelling, then
 * (when the object key is given) that the record belongs under that key. It
 * never throws for bad input and never returns a record it has not verified.
 */
export function readReleaseRecord(input: string | Uint8Array, options: ReadOptions): ReadResult {
  const bytes = typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(input);
  if (bytes.length > MAX_ENVELOPE_BYTES)
    return refuse('too-large', 'the object is too large to be a record');

  let envelope: unknown;
  try {
    envelope = JSON.parse(bytes.toString('utf8'));
  } catch {
    return refuse('not-json', 'the object is not JSON');
  }
  if (typeof envelope !== 'object' || envelope === null || Array.isArray(envelope)) {
    return refuse('bad-envelope', 'the envelope is not an object');
  }
  const fields = envelope as Record<string, unknown>;
  const names = Object.keys(fields).sort();
  if (names.length !== ENVELOPE_KEYS.length || names.some((name, i) => name !== ENVELOPE_KEYS[i])) {
    return refuse(
      'bad-envelope',
      `the envelope has exactly the fields ${ENVELOPE_KEYS.join(', ')}`
    );
  }
  const { format, keyId: claimedKeyId, payload: payloadText, signature: signatureText } = fields;
  if (
    typeof format !== 'string' ||
    typeof claimedKeyId !== 'string' ||
    typeof payloadText !== 'string' ||
    typeof signatureText !== 'string'
  ) {
    return refuse('bad-envelope', 'every envelope field must be a string');
  }
  if (format !== ENVELOPE_FORMAT) return refuse('unknown-format', 'the envelope format is not v1');

  const trusted = options.trustedKeys.find((key) => keyId(key) === claimedKeyId);
  if (trusted === undefined)
    return refuse('unknown-key', 'the envelope names a key that is not trusted');

  const payload = decodeBase64(payloadText);
  const signature = decodeBase64(signatureText);
  if (payload === undefined || signature === undefined || signature.length !== SIGNATURE_BYTES) {
    return refuse(
      'bad-encoding',
      'the payload or the signature is not canonical base64 of the right size'
    );
  }
  if (!verify(null, signedBytes(payload), trusted, signature)) {
    return refuse('bad-signature', 'the signature does not verify');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(payload.toString('utf8'));
  } catch {
    return refuse('bad-record', 'the signed payload is not JSON');
  }
  const checked = checkRecord(parsed);
  if (!checked.ok) return refuse('bad-record', checked.detail);
  if (!encodePayload(checked.value).equals(payload)) {
    return refuse(
      'non-canonical',
      'the signed payload is not the record in its one canonical spelling'
    );
  }
  if (options.objectKey !== undefined && options.objectKey !== recordObjectKey(checked.value)) {
    return refuse('wrong-name', 'the record is stored under a name that is not its own');
  }
  return { ok: true, record: checked.value, keyId: claimedKeyId };
}
