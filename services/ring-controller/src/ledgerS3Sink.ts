import { encodeObjectPath, sha256OfBytes, signV4 } from './awsSigV4.js';
import { LEDGER_BODY_NAME, LEDGER_SIGNATURE_NAME } from './promotionLedger.js';
import type { LedgerSink } from './promotionLedger.js';

/**
 * The sink that writes the signed promotion ledger to our Object Storage. The place, the
 * keys and the policy are `ghost-platform-docs/31-promotion-ledger-publication.md` and
 * `hetzner/promotionLedgerBucket.ts` in shared-infra, whose constants these must equal:
 * the writer key may `PutObject` under `LEDGER_FOLDER` and do nothing else, so this file
 * does nothing else. One call, `PutObject`, signed in process (`awsSigV4.ts`).
 */

/** The bucket. Equal to `PROMOTION_LEDGER_BUCKET` in shared-infra's `promotionLedgerBucket.ts`. */
export const LEDGER_BUCKET = 'branchleft-promotion-ledger';
/** The one folder the writer key may write. Equal to `PROMOTION_LEDGER_PREFIX` there. */
export const LEDGER_FOLDER = 'promotion-ledger/v1/';
/** The location of the estate's live Object Storage (shared-infra's `MEDIA_LOCATION`). */
export const LEDGER_REGION = 'nbg1';
/** One request each for the body and the signature, so a stuck store cannot hold a tick for long. */
export const DEFAULT_PUT_TIMEOUT_MS = 30 * 1000;

/** The access key id and secret the writer key holds. Never logged, never in an error. */
export interface LedgerWriterCredentials {
  accessKeyId: string;
  secretAccessKey: string;
}

export interface LedgerS3SinkOptions {
  /** An https origin, no path: the Object Storage endpoint. */
  endpoint: string;
  credentials: LedgerWriterCredentials;
  /** Defaults to `LEDGER_BUCKET`. A test may name another; a host input never does. */
  bucket?: string;
  region?: string;
  /** Defaults to the global `fetch`. */
  fetch?: typeof fetch;
  now?: () => Date;
  timeoutMs?: number;
}

export type LedgerSinkFailure =
  'bad-endpoint' | 'bad-name' | 'bad-credentials' | 'request-failed' | 'not-stored';

/** Names the failure and the object, never a credential, a header or a response body. */
export class LedgerSinkError extends Error {
  readonly code: LedgerSinkFailure;
  /** The HTTP status, when the store answered. */
  readonly status: number | undefined;

  constructor(code: LedgerSinkFailure, status?: number) {
    super(`ledger sink refused: ${code}${status === undefined ? '' : ` (HTTP ${status})`}`);
    this.name = 'LedgerSinkError';
    this.code = code;
    this.status = status;
  }
}

const ENDPOINT = /^https:\/\/([A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)(:[0-9]{1,5})?$/;
const ACCESS_KEY_ID = /^[A-Za-z0-9]{16,64}$/;
const SECRET_ACCESS_KEY = /^[\x21-\x7e]{16,128}$/;

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  [LEDGER_BODY_NAME]: 'application/json',
  [LEDGER_SIGNATURE_NAME]: 'text/plain; charset=utf-8',
};

/** The two names the controller publishes, and no others: the writer key is fenced to that folder. */
function isLedgerName(name: string): boolean {
  return name === LEDGER_BODY_NAME || name === LEDGER_SIGNATURE_NAME;
}

/** True for a credential pair of the shape Object Storage issues. Used by the key file loader too. */
export function isLedgerWriterCredentials(value: LedgerWriterCredentials): boolean {
  return ACCESS_KEY_ID.test(value.accessKeyId) && SECRET_ACCESS_KEY.test(value.secretAccessKey);
}

/** True for an https origin with no path, user name, query or fragment. */
export function isLedgerEndpoint(endpoint: string): boolean {
  return ENDPOINT.test(endpoint);
}

/**
 * Builds the sink. `put` stores one object with a single signed `PutObject` and resolves only
 * when the store answers 200; any other answer, a redirect, a refusal by the policy or a
 * network failure throws, so the publisher reports `upload-failed` and the object that was
 * there stays the last good one (an object store replaces an object only when a put succeeds).
 */
export function createS3LedgerSink(options: LedgerS3SinkOptions): LedgerSink {
  const match = ENDPOINT.exec(options.endpoint);
  if (match === null) throw new LedgerSinkError('bad-endpoint');
  if (!isLedgerWriterCredentials(options.credentials)) throw new LedgerSinkError('bad-credentials');
  const host = `${match[1] ?? ''}${match[2] ?? ''}`;
  const bucket = options.bucket ?? LEDGER_BUCKET;
  const region = options.region ?? LEDGER_REGION;
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? (() => new Date());
  const timeoutMs = options.timeoutMs ?? DEFAULT_PUT_TIMEOUT_MS;
  const { accessKeyId, secretAccessKey } = options.credentials;

  return {
    async put(name, bytes) {
      // The type already says so; this is for a caller that is not type-checked.
      if (!isLedgerName(name)) throw new LedgerSinkError('bad-name');
      const path = encodeObjectPath(`/${bucket}/${LEDGER_FOLDER}${name}`);
      const contentType = CONTENT_TYPES[name] ?? 'application/octet-stream';
      const signed = signV4({
        method: 'PUT',
        host,
        path,
        query: '',
        headers: { 'content-type': contentType },
        payloadSha256: sha256OfBytes(bytes),
        region,
        service: 's3',
        accessKeyId,
        secretAccessKey,
        now: now(),
      });
      let response: Response;
      try {
        response = await doFetch(`https://${host}${path}`, {
          method: 'PUT',
          headers: signed.headers,
          body: new Uint8Array(bytes),
          // A redirect would carry the signed request to another host.
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        throw new LedgerSinkError('request-failed');
      }
      // The body is not read: it is the store's text and has no place in a log or a hold.
      await response.body?.cancel().catch(() => undefined);
      if (response.status !== 200) throw new LedgerSinkError('not-stored', response.status);
    },
  };
}
