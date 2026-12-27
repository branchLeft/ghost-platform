import { createHash, verify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';

/**
 * The signed release record the release workflow writes to our object storage, read and verified
 * in process. This is a port of the writer's reader in `services/release-record/` (`envelope.ts`,
 * `record.ts`) and of the reader in ring-controller's `releaseRecord.ts`: the same envelope, the
 * same signed bytes and the same canonical spelling. The signature is Ed25519 over the format
 * label, the payload length and the payload, checked with `node:crypto` against a trusted public
 * key. Nothing here calls GitHub or a child process.
 *
 * Differences from the ring controller's port: the site image is the one name a record may hold
 * (`foreign-image` for any other), and a record dated more than ten minutes ahead of `now` is
 * refused (`future-accepted-at`). A reader that takes the newest record lives in `releaseSource.ts`.
 */

export const RECORD_SCHEMA = 'release-record/v1';
/** The folder every record lives under in the bucket. Holds live under `consent/` inside it. */
export const RECORD_PREFIX = 'release-records/v1/';
/** The image the sites run. A record that names any other image is not one of ours. */
export const TENANT_IMAGE = 'ghost-tenant';
export const ENVELOPE_FORMAT = 'branchleft-release-record/v1';
/** A record is a few hundred bytes. Anything past this is not one and is not parsed. */
export const MAX_ENVELOPE_BYTES = 64 * 1024;
/** A record accepted later than this past `now` is refused as dated in the future. */
export const FUTURE_TOLERANCE_MS = 10 * 60 * 1000;
const SIGNATURE_BYTES = 64;
const ENVELOPE_KEYS = ['format', 'keyId', 'payload', 'signature'];
const RECORD_KEYS = ['acceptedAt', 'ghostVersion', 'images', 'releaseNotesUrl', 'schema'];
/** The keys a v1 record may carry besides `RECORD_KEYS`: `goesBackTo`, which may be absent. */
const OPTIONAL_KEYS = ['goesBackTo'];
const VERSION = /^v[0-9]+\.[0-9]+\.[0-9]+$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const ACCEPTED_AT = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;
const MAX_URL_LENGTH = 2048;

export interface ReleaseRecord {
  readonly schema: typeof RECORD_SCHEMA;
  readonly ghostVersion: string;
  readonly images: Readonly<Record<string, string>>;
  readonly releaseNotesUrl: string;
  readonly acceptedAt: string;
  /**
   * The image digests proven, in CI, to start and work on a database this release has migrated.
   * Absent is no list; an empty list is an empty one. Either way no site may go back to a digest
   * that is not on it. The signature covers it: it is inside the signed payload (`verify` in
   * `readReleaseRecord`, over `signedBytes(payload)`).
   */
  readonly goesBackTo?: readonly string[];
}

/** Each refusal is one fixed word; the reader names it and nothing else about the bytes. */
export type RecordRefusal =
  | 'too-large'
  | 'not-json'
  | 'bad-envelope'
  | 'unknown-format'
  | 'unknown-key'
  | 'bad-encoding'
  | 'bad-signature'
  | 'bad-record'
  | 'foreign-image'
  | 'future-accepted-at'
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
  /** The reader's clock: a record accepted more than `FUTURE_TOLERANCE_MS` after it is refused. */
  readonly now: Date;
}

type Checked<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: 'bad-record' | 'foreign-image' };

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

function isHttpsUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_URL_LENGTH) {
    return false;
  }
  if (/\s/.test(value) || [...value].some((ch) => ch < ' ' || ch === '\u007f')) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === 'https:' && url.hostname !== '' && url.username === '' && url.password === ''
  );
}

/**
 * Checks an unknown value is exactly a v1 record and rebuilds it from the checked parts. An image
 * name other than the site image is `foreign-image`; every other shape problem is `bad-record`.
 */
export function checkRecord(value: unknown): Checked<ReleaseRecord> {
  if (!isPlainObject(value)) return { ok: false, reason: 'bad-record' };
  const keys = Object.keys(value);
  const allowed = [...RECORD_KEYS, ...OPTIONAL_KEYS];
  if (
    keys.some((key) => !allowed.includes(key)) ||
    RECORD_KEYS.some((key) => !keys.includes(key))
  ) {
    return { ok: false, reason: 'bad-record' };
  }
  let goesBackTo: string[] | undefined;
  if (keys.includes('goesBackTo')) {
    const list = value['goesBackTo'];
    if (!Array.isArray(list) || !list.every((d) => typeof d === 'string' && DIGEST.test(d))) {
      return { ok: false, reason: 'bad-record' };
    }
    goesBackTo = [...(list as string[])];
  }
  if (value['schema'] !== RECORD_SCHEMA) return { ok: false, reason: 'bad-record' };
  const version = value['ghostVersion'];
  if (typeof version !== 'string' || !VERSION.test(version))
    return { ok: false, reason: 'bad-record' };
  const images = value['images'];
  if (!isPlainObject(images)) return { ok: false, reason: 'bad-record' };
  const imageNames = Object.keys(images);
  if (imageNames.length === 0) return { ok: false, reason: 'bad-record' };
  if (imageNames.some((name) => name !== TENANT_IMAGE))
    return { ok: false, reason: 'foreign-image' };
  const digest = images[TENANT_IMAGE];
  if (typeof digest !== 'string' || !DIGEST.test(digest))
    return { ok: false, reason: 'bad-record' };
  if (!isHttpsUrl(value['releaseNotesUrl'])) return { ok: false, reason: 'bad-record' };
  const acceptedAt = value['acceptedAt'];
  if (typeof acceptedAt !== 'string' || !ACCEPTED_AT.test(acceptedAt)) {
    return { ok: false, reason: 'bad-record' };
  }
  const parsed = new Date(acceptedAt);
  if (Number.isNaN(parsed.getTime()) || `${parsed.toISOString().slice(0, 19)}Z` !== acceptedAt) {
    return { ok: false, reason: 'bad-record' };
  }
  return {
    ok: true,
    value: {
      schema: RECORD_SCHEMA,
      ghostVersion: version,
      images: { [TENANT_IMAGE]: digest },
      releaseNotesUrl: value['releaseNotesUrl'],
      acceptedAt,
      ...(goesBackTo !== undefined && { goesBackTo }),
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
      ...(record.goesBackTo !== undefined && { goesBackTo: record.goesBackTo }),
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
 * envelope shape, format, key, encoding, signature, the record's shape, its site image, its
 * acceptance time, its canonical spelling and its object key. Only a record whose signature
 * verifies is returned. It never throws for bad input.
 */
export function readReleaseRecord(input: Uint8Array, options: RecordReadOptions): RecordReadResult {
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
  if (!checked.ok) return { ok: false, reason: checked.reason };
  const acceptedMs = Date.parse(checked.value.acceptedAt);
  if (acceptedMs > options.now.getTime() + FUTURE_TOLERANCE_MS) {
    return { ok: false, reason: 'future-accepted-at' };
  }
  if (!encodePayload(checked.value).equals(payload)) return { ok: false, reason: 'non-canonical' };
  if (options.objectKey !== recordObjectKey(checked.value))
    return { ok: false, reason: 'wrong-name' };
  return { ok: true, record: checked.value };
}
