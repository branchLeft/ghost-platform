import { encodeObjectPath, sha256OfBytes, signV4 } from './awsSigV4.js';
import type { LedgerWriterCredentials } from './ledgerS3Sink.js';

/**
 * The read side of our Object Storage, for the release records only: a listing of one folder and a
 * read of one object, each one signed in process with the reader key (`awsSigV4.ts`). Nothing here
 * names a host but the endpoint the caller gives, and nothing here runs a child process.
 *
 * The reader key can read the bucket; the bucket is private. A redirect is refused, so a signed
 * request never follows to another host.
 */

/** One request each, so a stuck store cannot hold a reading for long. */
export const DEFAULT_STORE_TIMEOUT_MS = 30 * 1000;
/** A listing page holds up to this many keys; more pages are read up to the page limit, then refused. */
const MAX_LIST_PAGES = 10;

const ENDPOINT = /^https:\/\/([A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)(:[0-9]{1,5})?$/;
const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const REGION = /^[a-z0-9][a-z0-9-]{0,30}[a-z0-9]$/;
/** A key is read only when it is plain: the listing is parsed without an XML library. */
const PLAIN_KEY = /^[A-Za-z0-9._/-]+$/;
const PLAIN_TOKEN = /^[A-Za-z0-9+/=_-]+$/;

export type ReleaseStoreFailure =
  | 'bad-endpoint'
  | 'bad-bucket'
  | 'bad-region'
  | 'request-failed'
  | 'not-served'
  | 'too-large'
  | 'listing-malformed'
  | 'listing-truncated';

/** Names the failure and the HTTP status, never a credential, a header or a response body. */
export class ReleaseStoreError extends Error {
  readonly code: ReleaseStoreFailure;
  readonly status: number | undefined;

  constructor(code: ReleaseStoreFailure, status?: number) {
    super(`release store refused: ${code}${status === undefined ? '' : ` (HTTP ${status})`}`);
    this.name = 'ReleaseStoreError';
    this.code = code;
    this.status = status;
  }
}

export interface ReleaseObjectStore {
  /** Every key under `prefix`, across pages. Throws `ReleaseStoreError` on any failure. */
  list(prefix: string): Promise<string[]>;
  /** The object's bytes, refused when longer than `maxBytes`. Throws `ReleaseStoreError`. */
  get(key: string, maxBytes: number): Promise<Buffer>;
}

export interface ReleaseStoreOptions {
  /** An https origin, no path: the Object Storage endpoint. */
  endpoint: string;
  bucket: string;
  region: string;
  credentials: LedgerWriterCredentials;
  /** Defaults to the global `fetch`. */
  fetch?: typeof fetch;
  now?: () => Date;
  timeoutMs?: number;
}

/** Checks the fixed parts of the store's configuration. Run before any credential is read. */
export function assertReleaseStoreConfig(
  config: Pick<ReleaseStoreOptions, 'endpoint' | 'bucket' | 'region'>
): void {
  const named = ENDPOINT.exec(config.endpoint);
  if (named === null) throw new ReleaseStoreError('bad-endpoint');
  // The release records are never read from GitHub: a GitHub host here is a misconfiguration, refused.
  if (/(^|\.)github\.com$/i.test(named[1] ?? '')) throw new ReleaseStoreError('bad-endpoint');
  if (!BUCKET.test(config.bucket)) throw new ReleaseStoreError('bad-bucket');
  if (!REGION.test(config.region)) throw new ReleaseStoreError('bad-region');
}

/** The query string as it is sent and signed: keys sorted, each name and value encoded. */
function sortedQuery(params: Readonly<Record<string, string>>): string {
  return Object.keys(params)
    .sort()
    .map((name) => `${encodeURIComponent(name)}=${encodeURIComponent(params[name] ?? '')}`)
    .join('&');
}

/** The values of every `<tag>...</tag>` in a listing, in order. */
function tagValues(xml: string, tag: string): string[] {
  const pattern = new RegExp(`<${tag}>([^<]*)</${tag}>`, 'g');
  return [...xml.matchAll(pattern)].map((match) => match[1] ?? '');
}

/** Reads a response body, refusing one longer than `maxBytes` as it streams. */
async function readBounded(response: Response, maxBytes: number): Promise<Buffer> {
  if (response.body === null) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new ReleaseStoreError('too-large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** Builds the store. The key is used only for signing; nothing is logged. */
export function createReleaseObjectStore(options: ReleaseStoreOptions): ReleaseObjectStore {
  assertReleaseStoreConfig(options);
  const match = ENDPOINT.exec(options.endpoint);
  const host = `${match?.[1] ?? ''}${match?.[2] ?? ''}`;
  const { bucket, region } = options;
  const { accessKeyId, secretAccessKey } = options.credentials;
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? (() => new Date());
  const timeoutMs = options.timeoutMs ?? DEFAULT_STORE_TIMEOUT_MS;

  /** One signed GET. A redirect or any status but 200 is refused; the body is returned only for 200. */
  async function signedGet(path: string, query: string, maxBytes: number): Promise<Buffer> {
    const signed = signV4({
      method: 'GET',
      host,
      path,
      query,
      headers: {},
      payloadSha256: sha256OfBytes(Buffer.alloc(0)),
      region,
      service: 's3',
      accessKeyId,
      secretAccessKey,
      now: now(),
    });
    const url = `https://${host}${path}${query === '' ? '' : `?${query}`}`;
    let response: Response;
    try {
      response = await doFetch(url, {
        method: 'GET',
        headers: signed.headers,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new ReleaseStoreError('request-failed');
    }
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      throw new ReleaseStoreError('not-served', response.status);
    }
    return readBounded(response, maxBytes);
  }

  return {
    async list(prefix) {
      const keys: string[] = [];
      let token: string | undefined;
      for (let page = 1; ; page += 1) {
        if (page > MAX_LIST_PAGES) throw new ReleaseStoreError('listing-truncated');
        const params: Record<string, string> = {
          'list-type': '2',
          prefix,
          delimiter: '/',
        };
        if (token !== undefined) params['continuation-token'] = token;
        const xml = (await signedGet(`/${bucket}`, sortedQuery(params), 4 * 1024 * 1024)).toString(
          'utf8'
        );
        for (const key of tagValues(xml, 'Key')) {
          if (!PLAIN_KEY.test(key)) throw new ReleaseStoreError('listing-malformed');
          keys.push(key);
        }
        const truncated = tagValues(xml, 'IsTruncated');
        if (truncated.length !== 1 || (truncated[0] !== 'true' && truncated[0] !== 'false')) {
          throw new ReleaseStoreError('listing-malformed');
        }
        if (truncated[0] === 'false') return keys;
        const next = tagValues(xml, 'NextContinuationToken');
        if (next.length !== 1 || !PLAIN_TOKEN.test(next[0] ?? '')) {
          throw new ReleaseStoreError('listing-malformed');
        }
        token = next[0];
      }
    },
    async get(key, maxBytes) {
      if (!PLAIN_KEY.test(key)) throw new ReleaseStoreError('listing-malformed');
      return signedGet(encodeObjectPath(`/${bucket}/${key}`), '', maxBytes);
    },
  };
}
