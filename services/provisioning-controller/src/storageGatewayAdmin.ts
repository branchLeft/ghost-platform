import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import { PermanentStepError } from './errors.js';
import { readTrustedText, TrustedFileError } from './trustedFile.js';

/**
 * The controller's signed client for the storage gateway's admin interface (the gateway's
 * `credentials/admin.ts`, reached through its `admin-listener.ts`). It makes the two calls the
 * `mint-media-credential` step needs: disable every key of a folder, and mint one. Each request is
 * signed with the controller's own Ed25519 key, read by path at the time of use, and names the
 * caller `provisioning-controller`; the gateway checks that name, the timestamp, the nonce and the
 * signature over method, path and body (see the gateway's `adminAuth.ts`).
 *
 * A mint answer carries the one secret the gateway will ever give for that key id. This client
 * returns it to its caller and keeps no copy; the caller holds it in the hand-over.
 */

export const ADMIN_CALLER = 'provisioning-controller';

/** The four headers the gateway's `adminAuth.ts` reads. */
const HEADER = {
  caller: 'x-gateway-admin-caller',
  timestamp: 'x-gateway-admin-timestamp',
  nonce: 'x-gateway-admin-nonce',
  signature: 'x-gateway-admin-signature',
} as const;

const KEY_ID = /^[A-Z0-9]{16,64}$/;
/** The gateway's secret is 32 bytes, unpadded base64url: 43 characters. */
const SECRET = /^[A-Za-z0-9_-]{43}$/;
const TIMEOUT_MS = 30_000;
/** A PEM certificate block somewhere in the CA file. */
const CERTIFICATE = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/;
/** The most an answer may be: the gateway's answers are a few hundred bytes. */
export const MAX_ANSWER_BYTES = 64 * 1024;

export interface AdminWireRequest {
  readonly method: 'GET' | 'POST';
  /** The path only; the admin interface refuses a query string. */
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Buffer;
}

export interface AdminWireReply {
  readonly status: number;
  readonly body: string;
}

/** How a request reaches the gateway's admin listener. Production is HTTPS; a test supplies loopback. */
export interface AdminWire {
  send(request: AdminWireRequest): Promise<AdminWireReply>;
}

export interface StorageGatewayAdminOptions {
  readonly wire: AdminWire;
  /** The controller's Ed25519 private key, PEM (PKCS#8). Read by path at each use, never kept. */
  readonly keyFile: string;
  readonly now: () => number;
  /** A fresh nonce per request: 16 to 128 characters of letters, digits, dot, underscore or dash. */
  readonly nonce: () => string;
}

export interface MintRequest {
  readonly folder: string;
  readonly bucket: string;
  readonly uploadCeilingMib: number;
}

/** What a mint answer gives: the key id and its one secret. */
export interface MintedCredential {
  readonly keyId: string;
  readonly secret: string;
}

/**
 * Makes an admin wire over HTTPS to the gateway's origin, trusting only the CA in `caFile`. The CA
 * file is read at each request through the controller's trusted-file check (a regular file, owned by
 * the controller's user, not writable by group or others). An answer over `MAX_ANSWER_BYTES` is
 * refused and the connection dropped.
 */
export function httpsWire(origin: URL, caFile: string): AdminWire {
  return {
    send: async (req) => {
      const ca = await readTrustedText(caFile, { secret: false }).catch((e: unknown) => {
        if (e instanceof TrustedFileError) throw new PermanentStepError(e.message);
        throw e;
      });
      if (!CERTIFICATE.test(ca)) {
        // Named before any connection: with no CA the client would fall back to the system's trust.
        throw new PermanentStepError(`${caFile} holds no certificate`);
      }
      return new Promise<AdminWireReply>((resolve, reject) => {
        const out = httpsRequest(
          {
            protocol: 'https:',
            hostname: origin.hostname,
            port: origin.port === '' ? 443 : Number(origin.port),
            method: req.method,
            path: req.path,
            headers: { ...req.headers, 'content-length': String(req.body.length) },
            ca,
            rejectUnauthorized: true,
          },
          (res) => {
            const chunks: Buffer[] = [];
            let total = 0;
            res.on('data', (c: Buffer) => {
              total += c.length;
              if (total > MAX_ANSWER_BYTES) {
                out.destroy(new Error('the storage gateway answer is too large'));
                return;
              }
              chunks.push(c);
            });
            res.on('end', () => {
              if (total > MAX_ANSWER_BYTES) return;
              resolve({
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString('utf8'),
              });
            });
            res.on('error', reject);
          }
        );
        out.setTimeout(TIMEOUT_MS, () => out.destroy(new Error('the storage gateway timed out')));
        out.on('error', reject);
        out.end(req.body);
      });
    },
  };
}

/**
 * A refusal the controller can name without quoting the gateway: 400 and 403 mean the request or
 * the caller is wrong, and retrying cannot help. Everything else (401 may be clock drift at start-up,
 * 409 a race, 5xx, a timeout) is retried by the executor.
 */
function refused(what: string, status: number): Error {
  const message = `the storage gateway did not ${what} (HTTP ${status})`;
  return status === 400 || status === 403 ? new PermanentStepError(message) : new Error(message);
}

export class StorageGatewayAdmin {
  constructor(private readonly options: StorageGatewayAdminOptions) {}

  /** Disables every key the folder has. A folder the gateway never issued a key for has nothing to disable. */
  async disableFolder(folder: string): Promise<void> {
    const reply = await this.signed('POST', `/folders/${folder}/disable`, Buffer.alloc(0));
    if (reply.status === 200 || reply.status === 404) return;
    throw refused('disable the folder', reply.status);
  }

  /** Mints one key for the folder. The answer's secret is returned once; nothing here keeps it. */
  async mint(request: MintRequest): Promise<MintedCredential> {
    const body = Buffer.from(JSON.stringify(request), 'utf8');
    const reply = await this.signed('POST', '/credentials', body);
    if (reply.status !== 201) throw refused('mint the credential', reply.status);
    let parsed: unknown;
    try {
      parsed = JSON.parse(reply.body);
    } catch {
      throw new Error('the storage gateway answered a mint with text that is not JSON');
    }
    const keyId = (parsed as { keyId?: unknown } | null)?.keyId;
    const secret = (parsed as { secret?: unknown } | null)?.secret;
    if (typeof keyId !== 'string' || !KEY_ID.test(keyId)) {
      throw new Error('the storage gateway answered a mint without a well-formed key id');
    }
    if (typeof secret !== 'string' || !SECRET.test(secret)) {
      throw new Error('the storage gateway answered a mint without a well-formed secret');
    }
    return { keyId, secret };
  }

  private async signed(
    method: 'GET' | 'POST',
    path: string,
    body: Buffer
  ): Promise<AdminWireReply> {
    const key = await this.privateKey();
    const timestamp = String(Math.floor(this.options.now() / 1000));
    const nonce = this.options.nonce();
    const payload = Buffer.concat([
      Buffer.from(`${ADMIN_CALLER}\n${method}\n${path}\n${timestamp}\n${nonce}\n`, 'utf8'),
      body,
    ]);
    const signature = sign(null, payload, key).toString('base64');
    return this.options.wire.send({
      method,
      path,
      headers: {
        [HEADER.caller]: ADMIN_CALLER,
        [HEADER.timestamp]: timestamp,
        [HEADER.nonce]: nonce,
        [HEADER.signature]: signature,
        ...(body.length > 0 && { 'content-type': 'application/json' }),
      },
      body,
    });
  }

  /**
   * Reads the key file through the same checks as the controller's other key and state files (a
   * regular file, owned by the controller's user, no group or other access). Nothing it holds, and
   * no parser message, reaches an error.
   */
  private async privateKey(): Promise<KeyObject> {
    const path = this.options.keyFile;
    let text: string;
    try {
      text = await readTrustedText(path, { secret: true });
    } catch (e) {
      if (e instanceof TrustedFileError) throw new PermanentStepError(e.message);
      throw e;
    }
    let key: KeyObject;
    try {
      key = createPrivateKey({ key: text, format: 'pem' });
    } catch {
      throw new PermanentStepError(`${path} is not a PEM private key`);
    }
    if (key.asymmetricKeyType !== 'ed25519') {
      throw new PermanentStepError(`${path} is not an Ed25519 private key`);
    }
    return key;
  }
}
