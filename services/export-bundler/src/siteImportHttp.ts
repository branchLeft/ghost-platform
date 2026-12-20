/**
 * The HTTP client the site import uses inside the site's own container: Ghost's admin routes on
 * 127.0.0.1, signed with the site's migration key. The key is read by the caller and handed in
 * as a `sign` function, so a token is minted for each request and never reused: a token lives
 * five minutes, and a run longer than that would otherwise be refused partway through.
 */
import crypto from 'node:crypto';
import http from 'node:http';
import type { Readable } from 'node:stream';
import type { Uploader } from './promotionUpload.js';
import type { SiteHttp } from './siteImportRunner.js';

export const GHOST_PORT = 2368;
export const ADMIN_TOKEN_LIFETIME_SECONDS = 300;
/** A single admin request (one upload, one member) that takes longer than this fails the run. */
export const REQUEST_TIMEOUT_MS = 600_000;

/**
 * Ghost answers 200 or 201 when an import is done, and 202 when it has accepted an import that
 * runs in the background (members above 500, and content). The caller reads the result from the
 * database after 202, so 202 is an acceptance, not a failure.
 */
const IMPORT_ACCEPTED = [200, 201, 202];

/** Ghost's admin token, signed as Ghost's own admin client does. */
export function adminToken(
  id: string,
  secret: string,
  nowSeconds: number,
  lifetimeSeconds: number = ADMIN_TOKEN_LIFETIME_SECONDS
): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const head = `${enc({ alg: 'HS256', typ: 'JWT', kid: id })}.${enc({
    iat: nowSeconds,
    exp: nowSeconds + lifetimeSeconds,
    aud: '/admin/',
  })}`;
  const sig = crypto
    .createHmac('sha256', Buffer.from(secret, 'hex'))
    .update(head)
    .digest('base64url');
  return `Ghost ${head}.${sig}`;
}

export interface GhostHttpOptions {
  /** The site's public address; only its host name is sent, as Ghost's own proxy would. */
  readonly siteUrl: string;
  /** Returns a fresh authorization header value. Called once for every request. */
  readonly sign: () => string;
  readonly port?: number;
}

interface Sent {
  readonly status: number;
  readonly text: string;
}

/** A request body sent as it is read: a head, the file's own stream, a tail. Its length is known up front. */
interface StreamedBody {
  readonly head: Buffer;
  readonly tail: Buffer;
  readonly size: number;
  open(): Readable;
}

function ghostRequest(
  options: GhostHttpOptions,
  method: string,
  path: string,
  body: Buffer | StreamedBody,
  contentType: string
): Promise<Sent> {
  const host = new URL(options.siteUrl).host;
  const authorization = options.sign();
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port ?? GHOST_PORT,
        method,
        path: `/ghost/api/admin${path}`,
        headers: {
          host,
          origin: `https://${host}`,
          'x-forwarded-proto': 'https',
          authorization,
          'content-type': contentType,
          'content-length': Buffer.isBuffer(body)
            ? body.length
            : body.head.length + body.size + body.tail.length,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') })
        );
      }
    );
    // A request Ghost never answers fails the run. A plain timer, cleared when the answer or an error
    // arrives, so no socket timeout is left holding the process open after the run's last request.
    const timer = setTimeout(
      () => req.destroy(new Error('ghost did not answer in time')),
      REQUEST_TIMEOUT_MS
    );
    req.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    req.on('response', (res) => res.on('end', () => clearTimeout(timer)));
    if (Buffer.isBuffer(body)) {
      req.end(body);
      return;
    }
    const source = body.open();
    source.on('error', (error) => req.destroy(error));
    source.on('end', () => req.end(body.tail));
    req.write(body.head);
    source.pipe(req, { end: false });
  });
}

function multipart(
  field: string,
  filename: string,
  mime: string,
  data: Buffer
): { body: Buffer; type: string } {
  const boundary = `----siteimport${crypto.randomBytes(8).toString('hex')}`;
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`
  );
  return {
    body: Buffer.concat([head, data, Buffer.from(`\r\n--${boundary}--\r\n`)]),
    type: `multipart/form-data; boundary=${boundary}`,
  };
}

function streamedMultipart(
  field: string,
  filename: string,
  mime: string,
  size: number,
  open: () => Readable
): { body: StreamedBody; type: string } {
  const boundary = `----siteimport${crypto.randomBytes(8).toString('hex')}`;
  return {
    body: {
      head: Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`
      ),
      tail: Buffer.from(`\r\n--${boundary}--\r\n`),
      size,
      open,
    },
    type: `multipart/form-data; boundary=${boundary}`,
  };
}

const MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  flac: 'audio/flac',
  aac: 'audio/aac',
};

function mimeOf(filename: string): string {
  const ext = filename.slice(filename.lastIndexOf('.') + 1).toLowerCase();
  return MIME[ext] ?? 'application/octet-stream';
}

/** Ghost's admin routes for the import, as the runner uses them. */
export function ghostSiteHttp(options: GhostHttpOptions): SiteHttp {
  const send = async (path: string, part: { body: Buffer; type: string }) => {
    const res = await ghostRequest(options, 'POST', path, part.body, part.type);
    // The status only: a response body is never copied into an error.
    if (!IMPORT_ACCEPTED.includes(res.status)) {
      throw new Error(`ghost answered ${String(res.status)}`);
    }
  };
  const uploader: Uploader = async (request) => {
    const part = streamedMultipart(
      'file',
      request.filename,
      mimeOf(request.filename),
      request.size,
      request.open
    );
    const res = await ghostRequest(
      options,
      'POST',
      `/${request.route}/upload/`,
      part.body,
      part.type
    );
    if (res.status === 200 || res.status === 201) {
      const json = JSON.parse(res.text) as Record<string, { url?: unknown }[]>;
      const url = json[request.route]?.[0]?.url;
      if (typeof url !== 'string')
        return { ok: false, status: res.status, detail: 'no address', refusedByScanner: false };
      return { ok: true, url };
    }
    return {
      ok: false,
      status: res.status,
      detail: 'upload refused',
      refusedByScanner: res.status === 415,
    };
  };
  return {
    uploader,
    async importContent(bytes: Buffer) {
      await send('/db/', multipart('importfile', 'content.json', 'application/json', bytes));
    },
    async importMembersCsv(bytes: Buffer) {
      await send('/members/upload/', multipart('membersfile', 'members.csv', 'text/csv', bytes));
    },
  };
}
