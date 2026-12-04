import { createPublicKey, sign, verify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { MAX_ENVELOPE_BYTES, SIGNATURE_BYTES, decodeBase64, keyId } from './envelope.ts';
import type { RefusalReason } from './envelope.ts';
import {
  RECORD_PREFIX,
  TENANT_IMAGE,
  VERSION,
  checkImages,
  checkUrl,
  isPlainObject,
} from './record.ts';
import type { Checked } from './record.ts';

/**
 * The consent hold: what GitHub hands to our object storage when a release's
 * candidate lands on the consent route, so the ring controller and the owner can
 * tell "refused, awaiting consent" from "never ran". It is a second kind of
 * object, not a release: it has its own schema, its own envelope format, its own
 * signed label and its own folder, so the release reader refuses it and this
 * reader refuses a release. A hold moves no tenant. The reader here is the only
 * thing that may treat an object as a hold, and a release record is never one.
 *
 * Fixed fields, strictly checked, like a release record.
 */

export const HOLD_SCHEMA = 'release-consent-hold/v1';

/** The envelope format and the signed label of a hold. A release's is `branchleft-release-record/v1`. */
export const HOLD_FORMAT = 'branchleft-release-consent-hold/v1';

/**
 * The folder holds live in: inside the one folder the writer's key may write to
 * (`RECORD_PREFIX`), so no widening of that key is needed. A hold is never
 * stored beside a release; a release is never stored here.
 */
export const HOLD_PREFIX = `${RECORD_PREFIX}consent/`;

export interface ReleaseHold {
  readonly schema: typeof HOLD_SCHEMA;
  /** The Ghost release whose candidate was refused, as a plain tag such as `v6.66.0`. */
  readonly ghostVersion: string;
  /** The Ghost release the tenants run, as a plain tag. */
  readonly fromVersion: string;
  /** Image name to its digest. Always holds `ghost-tenant`; the digest the promotion attestation names. */
  readonly images: Readonly<Record<string, string>>;
  /** An https link to the release notes. */
  readonly releaseNotesUrl: string;
  /** When the release was held, UTC, whole seconds: `2026-12-03T10:15:00Z`. */
  readonly heldAt: string;
}

export type HoldReadResult =
  | { readonly ok: true; readonly hold: ReleaseHold; readonly keyId: string }
  | { readonly ok: false; readonly reason: RefusalReason; readonly detail: string };

export interface HoldReadOptions {
  /** The public keys a hold may be signed by. */
  readonly trustedKeys: readonly KeyObject[];
  /** The object key the bytes were read from. When given, the hold must belong under it. */
  readonly objectKey?: string;
}

const HELD_AT = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;
const HOLD_KEYS = ['fromVersion', 'ghostVersion', 'heldAt', 'images', 'releaseNotesUrl', 'schema'];
const ENVELOPE_KEYS = ['format', 'keyId', 'payload', 'signature'];

function checkHeldAt(value: unknown): Checked<string> {
  if (typeof value !== 'string' || !HELD_AT.test(value)) {
    return { ok: false, detail: 'heldAt must be UTC whole seconds, like 2026-12-03T10:15:00Z' };
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime()) || `${parsed.toISOString().slice(0, 19)}Z` !== value) {
    return { ok: false, detail: 'heldAt is not a real date and time' };
  }
  return { ok: true, value };
}

/** Checks an unknown value is exactly a v1 hold. Returns the hold, rebuilt from the checked parts. */
export function checkHold(value: unknown): Checked<ReleaseHold> {
  if (!isPlainObject(value)) return { ok: false, detail: 'a hold must be an object' };
  const keys = Object.keys(value).sort();
  if (keys.length !== HOLD_KEYS.length || keys.some((key, i) => key !== HOLD_KEYS[i])) {
    return { ok: false, detail: `a v1 hold has exactly the fields ${HOLD_KEYS.join(', ')}` };
  }
  if (value['schema'] !== HOLD_SCHEMA) {
    return { ok: false, detail: `schema must be ${HOLD_SCHEMA}` };
  }
  const version = value['ghostVersion'];
  if (typeof version !== 'string' || !VERSION.test(version)) {
    return { ok: false, detail: 'ghostVersion must be a plain tag such as v6.66.0' };
  }
  const from = value['fromVersion'];
  if (typeof from !== 'string' || !VERSION.test(from)) {
    return { ok: false, detail: 'fromVersion must be a plain tag such as v6.65.0' };
  }
  const images = checkImages(value['images']);
  if (!images.ok) return images;
  const url = checkUrl(value['releaseNotesUrl']);
  if (!url.ok) return url;
  const heldAt = checkHeldAt(value['heldAt']);
  if (!heldAt.ok) return heldAt;
  return {
    ok: true,
    value: {
      schema: HOLD_SCHEMA,
      ghostVersion: version,
      fromVersion: from,
      images: images.value,
      releaseNotesUrl: url.value,
      heldAt: heldAt.value,
    },
  };
}

/** The exact bytes that get signed: fixed key order, images sorted by name, no whitespace. */
export function encodeHoldPayload(hold: ReleaseHold): Buffer {
  const images: Record<string, string> = {};
  for (const name of Object.keys(hold.images).sort()) images[name] = hold.images[name] as string;
  return Buffer.from(
    JSON.stringify({
      schema: hold.schema,
      ghostVersion: hold.ghostVersion,
      fromVersion: hold.fromVersion,
      images,
      releaseNotesUrl: hold.releaseNotesUrl,
      heldAt: hold.heldAt,
    }),
    'utf8'
  );
}

/**
 * The object key a hold is stored under: the holds folder, the Ghost version and
 * the tenant image's digest. The reader requires a hold to be found under its
 * own key, so a validly signed hold cannot be copied over another's name.
 */
export function holdObjectKey(hold: ReleaseHold): string {
  const tenant = hold.images[TENANT_IMAGE] as string;
  return `${HOLD_PREFIX}${hold.ghostVersion}-${tenant.slice('sha256:'.length)}.json`;
}

/** What is signed: the hold's own label, the payload length and the payload. A release signature never verifies here. */
function signedBytes(payload: Buffer): Buffer {
  return Buffer.concat([Buffer.from(`${HOLD_FORMAT}\n${payload.length}\n`, 'utf8'), payload]);
}

/**
 * Signs a checked hold. Returns the envelope text, ready to be stored as the
 * object `holdObjectKey(hold)`. Throws for a hold that is not valid or a key that
 * is not an Ed25519 private key; the writer never signs what the reader refuses.
 */
export function signHold(hold: ReleaseHold, privateKey: KeyObject): string {
  const checked = checkHold(hold);
  if (!checked.ok) throw new Error(`refusing to sign: ${checked.detail}`);
  if (privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('refusing to sign: not an Ed25519 private key');
  }
  const payload = encodeHoldPayload(checked.value);
  const envelope = {
    format: HOLD_FORMAT,
    keyId: keyId(createPublicKey(privateKey)),
    payload: payload.toString('base64'),
    signature: sign(null, signedBytes(payload), privateKey).toString('base64'),
  };
  return `${JSON.stringify(envelope)}\n`;
}

function refuse(reason: RefusalReason, detail: string): HoldReadResult {
  return { ok: false, reason, detail };
}

/**
 * Reads one stored hold and refuses it unless every check holds, in the order
 * the release reader uses: size, JSON, envelope shape, format, key, encoding,
 * signature, the hold inside, its one canonical spelling, and (when the object
 * key is given) that it belongs under that key. A release record fails at the
 * format check. It never throws for bad input.
 */
export function readConsentHold(
  input: string | Uint8Array,
  options: HoldReadOptions
): HoldReadResult {
  const bytes = typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(input);
  if (bytes.length > MAX_ENVELOPE_BYTES)
    return refuse('too-large', 'the object is too large to be a hold');

  let envelope: unknown;
  try {
    envelope = JSON.parse(bytes.toString('utf8'));
  } catch {
    return refuse('not-json', 'the object is not JSON');
  }
  if (!isPlainObject(envelope)) return refuse('bad-envelope', 'the envelope is not an object');
  const names = Object.keys(envelope).sort();
  if (names.length !== ENVELOPE_KEYS.length || names.some((name, i) => name !== ENVELOPE_KEYS[i])) {
    return refuse(
      'bad-envelope',
      `the envelope has exactly the fields ${ENVELOPE_KEYS.join(', ')}`
    );
  }
  const { format, keyId: claimedKeyId, payload: payloadText, signature: signatureText } = envelope;
  if (
    typeof format !== 'string' ||
    typeof claimedKeyId !== 'string' ||
    typeof payloadText !== 'string' ||
    typeof signatureText !== 'string'
  ) {
    return refuse('bad-envelope', 'every envelope field must be a string');
  }
  if (format !== HOLD_FORMAT) return refuse('unknown-format', 'the envelope is not a consent hold');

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
  const checked = checkHold(parsed);
  if (!checked.ok) return refuse('bad-record', checked.detail);
  if (!encodeHoldPayload(checked.value).equals(payload)) {
    return refuse(
      'non-canonical',
      'the signed payload is not the hold in its one canonical spelling'
    );
  }
  if (options.objectKey !== undefined && options.objectKey !== holdObjectKey(checked.value)) {
    return refuse('wrong-name', 'the hold is stored under a name that is not its own');
  }
  return { ok: true, hold: checked.value, keyId: claimedKeyId };
}
