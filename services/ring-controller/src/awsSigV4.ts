import { createHash, createHmac } from 'node:crypto';

/**
 * AWS Signature Version 4 for one request, in process, with `node:crypto` and no
 * dependency. The controller needs it for one call (the ledger sink's `PutObject`), so
 * this is the header-signing form only: no presigned URL, no chunked payload, no
 * session token. The test holds it to the example AWS publishes for `PUT Object`.
 */

export interface SigV4Request {
  /** `PUT`, `GET`, ... in capitals. */
  method: string;
  /** The host header's value, with the port when it is not the scheme's. */
  host: string;
  /** The absolute path, already percent-encoded as it will be sent (see `encodeObjectPath`). */
  path: string;
  /** The query string as it will be sent, sorted and encoded; empty for none. */
  query: string;
  /** Headers to sign besides `host`, `x-amz-date` and `x-amz-content-sha256`; names in any case. */
  headers: Readonly<Record<string, string>>;
  /** The SHA-256 of the body, lower-case hex. */
  payloadSha256: string;
  region: string;
  /** The service in the credential scope; `s3` for Object Storage. */
  service: string;
  accessKeyId: string;
  secretAccessKey: string;
  now: Date;
}

export interface SignedHeaders {
  /** Every header to send: the ones given, plus `host`, `x-amz-date`, `x-amz-content-sha256` and `authorization`. */
  headers: Record<string, string>;
  /** The signature, lower-case hex, for a test to compare. */
  signature: string;
}

const sha256Hex = (data: string | Buffer): string =>
  createHash('sha256').update(data).digest('hex');
const hmac = (key: string | Buffer, data: string): Buffer =>
  createHmac('sha256', key).update(data, 'utf8').digest();

export function sha256OfBytes(bytes: Buffer): string {
  return sha256Hex(bytes);
}

/** `YYYYMMDDTHHMMSSZ`, in UTC. */
export function amzDate(now: Date): string {
  return now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');
}

/** The RFC 3986 form S3 signs: every byte but the unreserved ones is `%XX`, `/` kept between segments. */
export function encodeObjectPath(path: string): string {
  return path
    .split('/')
    .map((segment) =>
      encodeURIComponent(segment).replace(
        /[!'()*]/g,
        (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
      )
    )
    .join('/');
}

function trimValue(value: string): string {
  return value.trim().replace(/\s+/g, ' ');
}

export function signV4(request: SigV4Request): SignedHeaders {
  const stamp = amzDate(request.now);
  const day = stamp.slice(0, 8);
  const toSign: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    toSign[name.toLowerCase()] = trimValue(value);
  }
  toSign['host'] = request.host;
  toSign['x-amz-content-sha256'] = request.payloadSha256;
  toSign['x-amz-date'] = stamp;
  const names = Object.keys(toSign).sort();
  const canonicalHeaders = names.map((name) => `${name}:${toSign[name]}\n`).join('');
  const signedHeaders = names.join(';');
  const canonicalRequest = [
    request.method,
    request.path,
    request.query,
    canonicalHeaders,
    signedHeaders,
    request.payloadSha256,
  ].join('\n');
  const scope = `${day}/${request.region}/${request.service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', stamp, scope, sha256Hex(canonicalRequest)].join('\n');
  const dateKey = hmac(`AWS4${request.secretAccessKey}`, day);
  const regionKey = hmac(dateKey, request.region);
  const serviceKey = hmac(regionKey, request.service);
  const signingKey = hmac(serviceKey, 'aws4_request');
  const signature = createHmac('sha256', signingKey).update(stringToSign, 'utf8').digest('hex');
  const headers: Record<string, string> = { ...request.headers };
  headers['host'] = request.host;
  headers['x-amz-date'] = stamp;
  headers['x-amz-content-sha256'] = request.payloadSha256;
  headers['authorization'] =
    `AWS4-HMAC-SHA256 Credential=${request.accessKeyId}/${scope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return { headers, signature };
}
