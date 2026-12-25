/**
 * The seams of the storage gateway. The router and folder guard produce a
 * {@link GatewayRequest} and consume {@link SignatureVerifier} and
 * {@link CredentialStore}; the signature check and the credential store each
 * implement one. Extend these shapes rather than reshaping them.
 */

/**
 * One inbound HTTP request, exactly as the gateway received it, before any
 * decoding or normalisation. Both the verifier and the router read this
 * model; neither may rely on the other having cleaned it up. The upstream
 * request is rebuilt from the routed request, never from `rawTarget`.
 */
export interface GatewayRequest {
  /** Upper-case HTTP method, for example `PUT`. */
  readonly method: string;

  /**
   * The raw request target: path and query string byte for byte as sent,
   * with percent-encoding intact (`/bucket/folder/a%20b.png?uploadId=x`).
   * A signature is computed over this form, so it must never be decoded
   * before the verifier sees it.
   */
  readonly rawTarget: string;

  /**
   * Request headers with lower-cased names. A repeated header is carried as
   * an array in arrival order, never merged or dropped. The HTTP adapter must
   * build this from `headersDistinct` (or `rawHeaders`): Node's `headers`
   * merges repeated headers and would break that promise.
   */
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;

  /**
   * Lower-case hex SHA-256 of the body as received, computed by the body
   * stage while it spools the body. Absent only for a request with no body.
   * The signature check compares it with the signed `x-amz-content-sha256`
   * header and refuses when it is absent for a body-bearing method, or when
   * the two differ.
   */
  readonly bodySha256?: string;
}

/** Why a request was refused. Stable strings: they are logged and tested. Meanings: contracts.md#refusal-codes. */
export type RefusalCode =
  | 'internal-error'
  | 'signature-refused'
  | 'credential-not-active'
  | 'credential-invalid'
  | 'profile-not-allowed'
  | 'operation-not-allowed'
  | 'target-malformed'
  | 'bucket-not-allowed'
  | 'key-outside-folder'
  | 'multipart-not-allowed'
  | 'rate-limited'
  | 'writes-disabled'
  | 'upstream-timeout'
  | 'upstream-unavailable'
  | 'upstream-throttled'
  | 'tenant-upload-limit'
  | 'body-too-large'
  | 'body-incomplete'
  | 'file-kind-refused'
  | 'picture-refused';

/** A refusal: always carries a code, a client-safe message and an HTTP status. */
export interface Refusal {
  readonly code: RefusalCode;
  /** Safe to return to the caller: never names a folder, bucket or key. */
  readonly message: string;
  /** The HTTP status the gateway answers with: 4xx for a refused request, 5xx for a failure. */
  readonly status: number;
}

/** The outcome of a signature check. */
export type VerifyResult =
  | {
      readonly ok: true;
      /** The tenant's key id, taken from the verified signature's credential scope. */
      readonly keyId: string;
    }
  | { readonly ok: false; readonly refusal: Refusal };

/**
 * Checks that a request was signed by a tenant key and says which one.
 * Implementations accept only header-signed requests with a signed payload
 * hash; unsigned, streaming, presigned and SigV2 requests are refusals.
 */
export interface SignatureVerifier {
  verify(request: GatewayRequest): Promise<VerifyResult>;
}

/** Whether a tenant credential may currently be used. */
export type CredentialState =
  /** Normal operation. */
  | 'active'
  /** Switched off by an operator (a kill switch); every request is refused. */
  | 'disabled'
  /** Permanently withdrawn, for example after tenant departure. */
  | 'revoked';

/**
 * Which listener a credential is for. `media` is Ghost's put-only media path
 * and has no delete; `state` is a tenant's Pulumi state, which needs listing
 * and the deletion of lock objects. A record with no profile is `media`, so
 * every credential minted before the field existed keeps working unchanged.
 */
export type CredentialProfile = 'media' | 'state';

/** The profile of a record: absent is `media`; a value that is not a known profile is `undefined`, which no listener admits. */
export function credentialProfile(record: {
  readonly profile?: unknown;
}): CredentialProfile | undefined {
  if (record.profile === undefined || record.profile === 'media') return 'media';
  return record.profile === 'state' ? 'state' : undefined;
}

/** What a key id is allowed to touch. */
export interface CredentialRecord {
  /**
   * Which listener this credential may be presented to. Absent means `media`.
   * For a `state` credential `folder` is the tenant's opaque state prefix.
   */
  readonly profile?: CredentialProfile;
  /**
   * The tenant's opaque folder: one path segment, never the tenant's slug
   * and never containing `/`. Every object key must sit inside it.
   */
  readonly folder: string;
  /** The one shared bucket this tenant's folder lives in. */
  readonly bucket: string;
  readonly state: CredentialState;
  /**
   * When the credential was minted, as an ISO 8601 UTC timestamp. A key id is
   * never reissued, not even after revocation: the secret is derived from the
   * master secret and the key id, so a reissued id brings the old secret back.
   */
  readonly createdAt: string;
  /**
   * The most body bytes one request may carry, in MiB. Absent is refused,
   * never defaulted, as is a value that is not a positive whole number.
   */
  readonly uploadCeilingMib?: number;
}

/**
 * Maps a verified key id to the tenant's folder, bucket and state. Resolves
 * to `undefined` for a key id the store has never issued.
 */
export interface CredentialStore {
  lookup(keyId: string): Promise<CredentialRecord | undefined>;
}

/**
 * The seven request shapes Ghost 6.55 sends. The four multipart calls are
 * routed so they can be named, then refused by admission with
 * `multipart-not-allowed`: Ghost is given a threshold no upload reaches, so
 * the gateway forwards only the three single-request shapes. `AbortMultipartUpload`
 * is an HTTP `DELETE`; a `DELETE` of an object is not on this list.
 */
export const ALLOWED_OPERATIONS = [
  'PutObject',
  'CreateMultipartUpload',
  'UploadPart',
  'CompleteMultipartUpload',
  'AbortMultipartUpload',
  'HeadObject',
  'GetObject',
] as const;

export type AllowedOperation = (typeof ALLOWED_OPERATIONS)[number];

/**
 * Gives the signature check a tenant's SigV4 secret for a key id. Resolves
 * to `undefined` for a key id that was never issued or is not active, so
 * a disabled credential fails at the signature as well as at the store.
 * The secret is derived on each call and never cached or stored.
 */
export interface SigningSecretSource {
  signingSecret(keyId: string): Promise<string | undefined>;
}
