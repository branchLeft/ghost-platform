/**
 * The test mail sink's read route, as a process of its own (see
 * testMailSinkStore.md). It holds the sink token's file and the sink directory
 * and nothing else: no signing key, no database login, no mailer. The sender
 * writes to the same directory from another process.
 *
 *   POST /test-mail/read    Authorization: Bearer <token>    {"address": "..."}
 *
 * Every other method and path is 404. The answer is `answerSinkRead`'s, in its
 * order: no token configured is 404 (the route is absent), a wrong or missing
 * token is 401 and reads nothing, an address outside the reserved class or with
 * nothing unexpired held is 404, and otherwise 200 with the mail, which the read
 * deletes. The token is read from its file on every request, so the route is
 * absent while the file is, and a rotated token takes effect at once.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { answerSinkRead, type MailSinkStore } from './testMailSink.js';

export const SINK_READ_PATH = '/test-mail/read';

/** A request body is one address; anything bigger is refused unread. */
export const MAX_READ_BODY_BYTES = 2048;

const READ_BODY = z.object({ address: z.string().min(1).max(320) }).strict();

export interface SinkReadHandlerDeps {
  readonly store: MailSinkStore;
  /** The configured token, or undefined while there is none. Read on every request. */
  readonly readToken: () => Promise<string | undefined>;
  /** Reason codes only: never a token, an address or a mail. */
  readonly log: (line: string) => void;
}

/** Thrown, with no content, when a body is over the cap. */
class BodyTooLargeError extends Error {}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += buffer.length;
    if (total > MAX_READ_BODY_BYTES) throw new BodyTooLargeError();
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** The token of an `Authorization: Bearer <token>` header, or undefined for anything else. */
export function bearerToken(header: string | undefined): string | undefined {
  const match = /^Bearer ([^\s]+)$/i.exec(header ?? '');
  return match?.[1];
}

function send(
  res: ServerResponse,
  status: number,
  body?: unknown,
  headers: Record<string, string> = {}
): void {
  const text = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, {
    'Cache-Control': 'no-store',
    ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    ...headers,
  });
  res.end(text);
}

/** Reads the token file: absent or empty is no token; any other failure is thrown. */
export async function readTokenFile(path: string): Promise<string | undefined> {
  try {
    const text = (await readFile(path, 'utf8')).trim();
    return text === '' ? undefined : text;
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return undefined;
    throw error;
  }
}

export function createSinkReadHandler(
  deps: SinkReadHandlerDeps
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    const path = (req.url ?? '').split('?')[0];
    if (req.method !== 'POST' || path !== SINK_READ_PATH) {
      req.resume();
      send(res, 404);
      return;
    }
    let expectedToken: string | undefined;
    try {
      expectedToken = await deps.readToken();
    } catch {
      deps.log('sink-read: the token file could not be read');
      req.resume();
      send(res, 503);
      return;
    }
    if (expectedToken === undefined) {
      // No token: the route is absent for every caller, before any body is read.
      req.resume();
      send(res, 404);
      return;
    }
    let body: z.infer<typeof READ_BODY>;
    try {
      body = READ_BODY.parse(JSON.parse(await readBody(req)));
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        deps.log('sink-read: 413');
        send(res, 413, undefined, { Connection: 'close' });
        return;
      }
      deps.log('sink-read: 400');
      send(res, 400);
      return;
    }
    const answer = await answerSinkRead({
      sink: deps.store,
      expectedToken,
      presentedToken: bearerToken(req.headers.authorization),
      address: body.address,
    });
    deps.log(`sink-read: ${answer.status}`);
    if (answer.status === 200) {
      send(res, 200, {
        messages: answer.messages.map((m) => ({
          subject: m.subject,
          text: m.text,
          receivedAt: m.receivedAt.toISOString(),
        })),
      });
    } else if (answer.status === 401) {
      send(res, 401, undefined, { 'WWW-Authenticate': 'Bearer' });
    } else {
      send(res, 404);
    }
  };
}

/** A server for the read route. It is not listening: the caller picks the address. */
export function createSinkReadServer(deps: SinkReadHandlerDeps): Server {
  const handle = createSinkReadHandler(deps);
  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      deps.log('sink-read: 500');
      if (!res.headersSent) send(res, 500);
      else res.destroy();
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  server.keepAliveTimeout = 5_000;
  return server;
}

export interface SinkReaderConfig {
  readonly host: string;
  readonly port: number;
  readonly dir: string;
  readonly tokenFile: string;
}

// The unspecified addresses, as the URL parser spells them: every interface.
const WILDCARD_V6 = new Set(['[::]', '[::ffff:0:0]']);

/**
 * True only for one IP literal that is not the unspecified address in any spelling
 * (`0.0.0.0`, `::`, `::0`, `::ffff:0.0.0.0`). A name, a short form such as `0`, or
 * a zone-scoped address is refused: the listen address is one named interface.
 */
function isOneInterface(host: string): boolean {
  const kind = isIP(host);
  if (kind === 4) return !host.split('.').every((part) => Number(part) === 0);
  if (kind === 6) {
    try {
      return !WILDCARD_V6.has(new URL(`http://[${host}]`).hostname);
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * The one wildcard the reader accepts: `0.0.0.0`, and only when the process says it
 * runs in a container (`SINK_WILDCARD_IN_CONTAINER=yes`, exactly), where the listen
 * address is the container's own and the exposure is set by the host's publish
 * address. Every other wildcard spelling is still refused, flag or not.
 */
function isContainerWildcard(
  host: string,
  env: Readonly<Record<string, string | undefined>>
): boolean {
  return host === '0.0.0.0' && env.SINK_WILDCARD_IN_CONTAINER === 'yes';
}

/**
 * The reader's settings, from its environment. Every one is required and none has a
 * default: the listen address is named, never the wildcard (bar the one container
 * opt-in above), and a refusal names the variable and never a value.
 */
export function parseSinkReaderEnv(
  env: Readonly<Record<string, string | undefined>>
): SinkReaderConfig {
  const host = env.SINK_LISTEN_HOST ?? '';
  if (!isOneInterface(host.trim()) && !isContainerWildcard(host.trim(), env)) {
    throw new Error('SINK_LISTEN_HOST must be one IP address, not the wildcard');
  }
  const portText = env.SINK_PORT ?? '';
  const port = Number(portText);
  if (!/^\d+$/.test(portText) || port < 1024 || port > 65535) {
    throw new Error('SINK_PORT must be a whole number from 1024 to 65535');
  }
  const dir = env.SINK_DIR ?? '';
  if (!isAbsolute(dir)) throw new Error('SINK_DIR must be an absolute path');
  const tokenFile = env.SINK_TOKEN_FILE ?? '';
  if (!isAbsolute(tokenFile)) throw new Error('SINK_TOKEN_FILE must be an absolute path');
  return { host: host.trim(), port, dir, tokenFile };
}
