/**
 * The release record: what GitHub hands to our object storage for one accepted
 * release. The ring controller reads it and nothing else to learn which image
 * to take through the rings. The envelope that signs it is in `envelope.ts`.
 *
 * Fixed fields, strictly checked. A record with a field this version does not
 * know is refused, not tolerated, so a new field is a new schema.
 */

export const RECORD_SCHEMA = 'release-record/v1';

/** The folder in the bucket every record lives under, and the only place the writer's key may write. */
export const RECORD_PREFIX = 'release-records/v1/';

/** The image the rings move tenants to. A record without it is not a release. */
export const TENANT_IMAGE = 'ghost-tenant';

export interface ReleaseRecord {
  readonly schema: typeof RECORD_SCHEMA;
  /** The Ghost release the images carry, as a plain tag such as `v6.66.0`. */
  readonly ghostVersion: string;
  /** Image name to its pushed digest, `sha256:` and 64 hex. Always holds `ghost-tenant`. */
  readonly images: Readonly<Record<string, string>>;
  /** An https link to the release notes. Sent to tenant admins in the upgrade email. */
  readonly releaseNotesUrl: string;
  /** When the release was accepted, UTC, whole seconds: `2026-12-03T10:15:00Z`. */
  readonly acceptedAt: string;
  /**
   * Optional. The image digests (`sha256:` and 64 hex, ascending, no repeats) a
   * passed rollback proof showed this release can be sent back to. Only the
   * writer fills it, from a proof that was accepted clean for this release's
   * tenant image; absent when no such proof exists. Signed with the rest.
   */
  readonly goesBackTo?: readonly string[];
}

export type Checked<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly detail: string };

export const VERSION = /^v[0-9]+\.[0-9]+\.[0-9]+$/;
const IMAGE_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const DIGEST = /^sha256:[0-9a-f]{64}$/;
const ACCEPTED_AT = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;
const MAX_IMAGES = 16;
const MAX_URL_LENGTH = 2048;
const MAX_GOES_BACK_TO = 16;
const RECORD_KEYS = ['acceptedAt', 'ghostVersion', 'images', 'releaseNotesUrl', 'schema'];
/** The one optional field a v1 record may carry. Its absence keeps the bytes of every earlier record. */
export const GOES_BACK_TO = 'goesBackTo';

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function checkImages(value: unknown): Checked<Record<string, string>> {
  if (!isPlainObject(value)) return { ok: false, detail: 'images must be an object' };
  const names = Object.keys(value);
  if (names.length === 0 || names.length > MAX_IMAGES) {
    return { ok: false, detail: `images must hold 1 to ${MAX_IMAGES} entries` };
  }
  const images: Record<string, string> = {};
  for (const name of names) {
    const digest = value[name];
    if (!IMAGE_NAME.test(name)) return { ok: false, detail: 'an image name is not a plain name' };
    if (typeof digest !== 'string' || !DIGEST.test(digest)) {
      return { ok: false, detail: `the digest of ${name} is not sha256:<64 hex>` };
    }
    images[name] = digest;
  }
  if (!(TENANT_IMAGE in images)) return { ok: false, detail: `images has no ${TENANT_IMAGE}` };
  return { ok: true, value: images };
}

export function checkUrl(value: unknown): Checked<string> {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_URL_LENGTH) {
    return { ok: false, detail: 'releaseNotesUrl must be a link of up to 2048 characters' };
  }
  // No whitespace or control character: the link goes into an email.
  if (/\s/.test(value) || [...value].some((ch) => ch < ' ' || ch === '\u007f')) {
    return { ok: false, detail: 'releaseNotesUrl holds whitespace or a control character' };
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, detail: 'releaseNotesUrl is not a link' };
  }
  if (url.protocol !== 'https:' || url.hostname === '') {
    return { ok: false, detail: 'releaseNotesUrl must be an https link' };
  }
  if (url.username !== '' || url.password !== '') {
    return { ok: false, detail: 'releaseNotesUrl must not carry credentials' };
  }
  return { ok: true, value };
}

function checkAcceptedAt(value: unknown): Checked<string> {
  if (typeof value !== 'string' || !ACCEPTED_AT.test(value)) {
    return { ok: false, detail: 'acceptedAt must be UTC whole seconds, like 2026-12-03T10:15:00Z' };
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime()) || `${parsed.toISOString().slice(0, 19)}Z` !== value) {
    return { ok: false, detail: 'acceptedAt is not a real date and time' };
  }
  return { ok: true, value };
}

/**
 * The digests a record says it goes back to. Strictly ascending, so there is one
 * spelling of the list; never the tenant image's own digest.
 */
export function checkGoesBackTo(value: unknown, tenantDigest: string): Checked<readonly string[]> {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_GOES_BACK_TO) {
    return {
      ok: false,
      detail: `goesBackTo must hold 1 to ${MAX_GOES_BACK_TO} digests when present`,
    };
  }
  let previous = '';
  for (const digest of value) {
    if (typeof digest !== 'string' || !DIGEST.test(digest)) {
      return { ok: false, detail: 'a goesBackTo entry is not sha256:<64 hex>' };
    }
    if (digest === tenantDigest) {
      return { ok: false, detail: 'goesBackTo names the release itself' };
    }
    if (digest <= previous) {
      return { ok: false, detail: 'goesBackTo must be ascending and hold no repeats' };
    }
    previous = digest;
  }
  return { ok: true, value: value as string[] };
}

/** Checks an unknown value is exactly a v1 record. Returns the record, rebuilt from the checked parts. */
export function checkRecord(value: unknown): Checked<ReleaseRecord> {
  if (!isPlainObject(value)) return { ok: false, detail: 'a record must be an object' };
  const keys = Object.keys(value).sort();
  const withOptional = [...RECORD_KEYS, GOES_BACK_TO].sort();
  const isBase =
    keys.length === RECORD_KEYS.length && keys.every((key, i) => key === RECORD_KEYS[i]);
  const isWithGoesBack =
    keys.length === withOptional.length && keys.every((key, i) => key === withOptional[i]);
  if (!isBase && !isWithGoesBack) {
    return {
      ok: false,
      detail: `a v1 record has exactly the fields ${RECORD_KEYS.join(', ')}, and optionally ${GOES_BACK_TO}`,
    };
  }
  if (value['schema'] !== RECORD_SCHEMA) {
    return { ok: false, detail: `schema must be ${RECORD_SCHEMA}` };
  }
  const version = value['ghostVersion'];
  if (typeof version !== 'string' || !VERSION.test(version)) {
    return { ok: false, detail: 'ghostVersion must be a plain tag such as v6.66.0' };
  }
  const images = checkImages(value['images']);
  if (!images.ok) return images;
  const url = checkUrl(value['releaseNotesUrl']);
  if (!url.ok) return url;
  const acceptedAt = checkAcceptedAt(value['acceptedAt']);
  if (!acceptedAt.ok) return acceptedAt;
  const base = {
    schema: RECORD_SCHEMA,
    ghostVersion: version,
    images: images.value,
    releaseNotesUrl: url.value,
    acceptedAt: acceptedAt.value,
  } as const;
  if (!isWithGoesBack) return { ok: true, value: base };
  const goesBack = checkGoesBackTo(value[GOES_BACK_TO], images.value[TENANT_IMAGE] as string);
  if (!goesBack.ok) return goesBack;
  return { ok: true, value: { ...base, goesBackTo: goesBack.value } };
}

/**
 * The exact bytes that get signed. Fixed key order, images sorted by name, no
 * whitespace: the same record is always the same bytes, and the reader refuses
 * any other spelling of it (a duplicate key, extra whitespace, a reordering).
 */
export function encodePayload(record: ReleaseRecord): Buffer {
  const images: Record<string, string> = {};
  for (const name of Object.keys(record.images).sort())
    images[name] = record.images[name] as string;
  // The optional field is part of the signed bytes when it is present, and absent
  // from them when it is not: a record written before the field is the same bytes.
  const goesBack =
    record.goesBackTo === undefined ? {} : { [GOES_BACK_TO]: [...record.goesBackTo] };
  return Buffer.from(
    JSON.stringify({
      schema: record.schema,
      ghostVersion: record.ghostVersion,
      images,
      releaseNotesUrl: record.releaseNotesUrl,
      acceptedAt: record.acceptedAt,
      ...goesBack,
    }),
    'utf8'
  );
}

/**
 * The object key a record is stored under: the folder, the Ghost version and
 * the tenant image's digest. The reader requires a record to be found under
 * its own key, so a validly signed record cannot be copied over another's name.
 */
export function recordObjectKey(record: ReleaseRecord): string {
  const tenant = record.images[TENANT_IMAGE] as string;
  return `${RECORD_PREFIX}${record.ghostVersion}-${tenant.slice('sha256:'.length)}.json`;
}
