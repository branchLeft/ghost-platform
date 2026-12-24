import { createHash, verify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';

/**
 * The signed release record the release workflow writes to our object storage, read and
 * verified in process. This is a port of the writer's reader in `services/release-record/`
 * (`envelope.ts`, `record.ts`): the same envelope, the same signed bytes and the same
 * canonical spelling. The signature is Ed25519 over the format label, the payload length and
 * the payload, checked with `node:crypto` against a committed public key. Nothing here calls
 * GitHub or a child process.
 */

export const RECORD_SCHEMA = 'release-record/v1';
/** The folder every record lives under in the bucket. */
export const RECORD_PREFIX = 'release-records/v1/';
/** The image the rings move tenants to. A record without it is not a release. */
export const TENANT_IMAGE = 'ghost-tenant';
export const ENVELOPE_FORMAT = 'branchleft-release-record/v1';
/** A record is a few hundred bytes. Anything past this is not one and is not parsed. */
export const MAX_ENVELOPE_BYTES = 64 * 1024;
const SIGNATURE_BYTES = 64;
const ENVELOPE_KEYS = ['format', 'keyId', 'payload', 'signature'];
const RECORD_KEYS = ['acceptedAt', 'ghostVersion', 'images', 'releaseNotesUrl', 'schema'];
const VERSION = /^v[0-9]+\.[0-9]+\.[0-9]+$/;
const IMAGE_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const ACCEPTED_AT = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;
const MAX_IMAGES = 16;
const MAX_URL_LENGTH = 2048;

export interface ReleaseRecord {
  readonly schema: typeof RECORD_SCHEMA;
  readonly ghostVersion: string;
  readonly images: Readonly<Record<string, string>>;
  readonly releaseNotesUrl: string;
  readonly acceptedAt: string;
}

export type RecordRefusal =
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

export type RecordReadResult =
  | { readonly ok: true; readonly record: ReleaseRecord }
  | { readonly ok: false; readonly reason: RecordRefusal };

export interface RecordReadOptions {
  /** The public keys a record may be signed by. The reader trusts no key because an envelope names it. */
  readonly trustedKeys: readonly KeyObject[];
  /** The object key the bytes were read from. The record must belong under it. */
  readonly objectKey: string;
}

type Checked<T> = { readonly ok: true; readonly value: T } | { readonly ok: false };
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The id of a key: the SHA-256 of its public key's DER form, in hex. */
export function keyIdOf(publicKey: KeyObject): string {
  return createHash('sha256')
    .update(publicKey.export({ type: 'spki', format: 'der' }))
    .digest('hex');
}

function signedBytes(payload: Buffer): Buffer {
  return Buffer.concat([Buffer.from(`${ENVELOPE_FORMAT}\n${payload.length}\n`, 'utf8'), payload]);
}

/** Base64 that decodes and re-encodes to the same text. */
function decodeBase64(text: string): Buffer | undefined {
  const bytes = Buffer.from(text, 'base64');
  return bytes.toString('base64') === text ? bytes : undefined;
}

function checkImages(value: unknown): Checked<Record<string, string>> {
  if (!isPlainObject(value)) return { ok: false };
  const names = Object.keys(value);
  if (names.length === 0 || names.length > MAX_IMAGES) return { ok: false };
  const images: Record<string, string> = {};
  for (const name of names) {
    const digest = value[name];
    if (!IMAGE_NAME.test(name) || typeof digest !== 'string' || !DIGEST.test(digest)) {
      return { ok: false };
    }
    images[name] = digest;
  }
  return TENANT_IMAGE in images ? { ok: true, value: images } : { ok: false };
}

function checkUrl(value: unknown): Checked<string> {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_URL_LENGTH) {
    return { ok: false };
  }
  if (/\s/.test(value) || [...value].some((ch) => ch < ' ' || ch === '\u007f')) {
    return { ok: false };
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false };
  }
  if (url.protocol !== 'https:' || url.hostname === '') return { ok: false };
  if (url.username !== '' || url.password !== '') return { ok: false };
  return { ok: true, value };
}

function checkAcceptedAt(value: unknown): Checked<string> {
  if (typeof value !== 'string' || !ACCEPTED_AT.test(value)) return { ok: false };
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime()) || `${parsed.toISOString().slice(0, 19)}Z` !== value) {
    return { ok: false };
  }
  return { ok: true, value };
}

/** Checks an unknown value is exactly a v1 record, and rebuilds it from the checked parts. */
function checkRecord(value: unknown): Checked<ReleaseRecord> {
  if (!isPlainObject(value)) return { ok: false };
  const keys = Object.keys(value).sort();
  if (keys.length !== RECORD_KEYS.length || keys.some((key, i) => key !== RECORD_KEYS[i])) {
    return { ok: false };
  }
  if (value['schema'] !== RECORD_SCHEMA) return { ok: false };
  const version = value['ghostVersion'];
  if (typeof version !== 'string' || !VERSION.test(version)) return { ok: false };
  const images = checkImages(value['images']);
  if (!images.ok) return { ok: false };
  const url = checkUrl(value['releaseNotesUrl']);
  if (!url.ok) return { ok: false };
  const acceptedAt = checkAcceptedAt(value['acceptedAt']);
  if (!acceptedAt.ok) return { ok: false };
  return {
    ok: true,
    value: {
      schema: RECORD_SCHEMA,
      ghostVersion: version,
      images: images.value,
      releaseNotesUrl: url.value,
      acceptedAt: acceptedAt.value,
    },
  };
}

/** The writer's one canonical spelling: fixed key order, images sorted by name, no whitespace. */
export function encodePayload(record: ReleaseRecord): Buffer {
  const images: Record<string, string> = {};
  for (const name of Object.keys(record.images).sort()) {
    images[name] = record.images[name] as string;
  }
  return Buffer.from(
    JSON.stringify({
      schema: record.schema,
      ghostVersion: record.ghostVersion,
      images,
      releaseNotesUrl: record.releaseNotesUrl,
      acceptedAt: record.acceptedAt,
    }),
    'utf8'
  );
}

/** The object key a record is stored under: the folder, the Ghost version and the tenant digest. */
export function recordObjectKey(record: ReleaseRecord): string {
  const tenant = record.images[TENANT_IMAGE] as string;
  return `${RECORD_PREFIX}${record.ghostVersion}-${tenant.slice('sha256:'.length)}.json`;
}

/**
 * Reads one stored object and refuses it unless every check holds, in this order: size, JSON,
 * envelope shape, format, key, encoding, signature, then the record inside, its canonical
 * spelling and its object key. The record is returned only after the signature verifies.
 */
export function readReleaseRecord(
  input: Uint8Array,
  options: RecordReadOptions
): RecordReadResult {
  const bytes = Buffer.from(input);
  if (bytes.length > MAX_ENVELOPE_BYTES) return { ok: false, reason: 'too-large' };

  let envelope: unknown;
  try {
    envelope = JSON.parse(bytes.toString('utf8'));
  } catch {
    return { ok: false, reason: 'not-json' };
  }
  if (!isPlainObject(envelope)) return { ok: false, reason: 'bad-envelope' };
  const names = Object.keys(envelope).sort();
  if (names.length !== ENVELOPE_KEYS.length || names.some((name, i) => name !== ENVELOPE_KEYS[i])) {
    return { ok: false, reason: 'bad-envelope' };
  }
  const format = envelope['format'];
  const claimedKeyId = envelope['keyId'];
  const payloadText = envelope['payload'];
  const signatureText = envelope['signature'];
  if (
    typeof format !== 'string' ||
    typeof claimedKeyId !== 'string' ||
    typeof payloadText !== 'string' ||
    typeof signatureText !== 'string'
  ) {
    return { ok: false, reason: 'bad-envelope' };
  }
  if (format !== ENVELOPE_FORMAT) return { ok: false, reason: 'unknown-format' };

  const trusted = options.trustedKeys.find((key) => keyIdOf(key) === claimedKeyId);
  if (trusted === undefined) return { ok: false, reason: 'unknown-key' };

  const payload = decodeBase64(payloadText);
  const signature = decodeBase64(signatureText);
  if (payload === undefined || signature === undefined || signature.length !== SIGNATURE_BYTES) {
    return { ok: false, reason: 'bad-encoding' };
  }
  if (!verify(null, signedBytes(payload), trusted, signature)) {
    return { ok: false, reason: 'bad-signature' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(payload.toString('utf8'));
  } catch {
    return { ok: false, reason: 'bad-record' };
  }
  const checked = checkRecord(parsed);
  if (!checked.ok) return { ok: false, reason: 'bad-record' };
  if (!encodePayload(checked.value).equals(payload)) return { ok: false, reason: 'non-canonical' };
  if (options.objectKey !== recordObjectKey(checked.value)) {
    return { ok: false, reason: 'wrong-name' };
  }
  return { ok: true, record: checked.value };
}
