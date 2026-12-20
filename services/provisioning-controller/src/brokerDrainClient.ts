/**
 * The broker's demo drain routes, as a client (workspace#3613, ghost-platform#1535 at head
 * 1f54b355736e1ea28c1338b4ddc06425e851b708; read that head's `services/broker/openapi.yaml`
 * before changing a word here, heads move).
 *
 * `POST /demo-drain` and `POST /demo-undrain` take `{ slot, hostname, promotionId }`: the slot is
 * `0` to `5`, the hostname is the demo's current public hostname (the broker refuses with
 * `wrong-demo` unless it is the slot's hostname now) and the promotion that makes the drain. Each
 * request is signed with the controller's Ed25519 key over `METHOD\nPATH\nTIMESTAMP\nNONCE\n` and the
 * raw body, as the broker's `signing.ts` has it; a fresh nonce goes with every call, so a resend is
 * never taken for a replay.
 *
 * `drained` means both colours are closed and the edge has had time to notice. Answers are reduced
 * to the words the promotion steps act on (`DrainReply`, `UndrainReply`); nothing here throws.
 */

import { createPrivateKey, randomBytes, sign } from 'node:crypto';
import type { DemoDrainClient, DrainReply, UndrainReply } from './promotionHosts.js';

const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
/**
 * The broker's longest answer is 34 s (30 s to confirm the drain and 4 s for the edge, its slot lock held
 * throughout). The client waits well past that, as the broker's own client does (#1535): a client that
 * gives up first leaves the demo closed with nobody to say so.
 */
export const DEFAULT_BROKER_TIMEOUT_MS = 120_000;
const SLOT = /^[0-5]$/;

export interface BrokerDrainOptions {
  /** The broker's address, with no path. */
  readonly baseUrl: string;
  /** The controller's Ed25519 private key, 32 raw bytes. */
  readonly privateKeyRaw: Buffer;
  readonly fetch?: typeof globalThis.fetch;
  readonly nowSeconds?: () => number;
  readonly nonce?: () => string;
  readonly timeoutMs?: number;
}

export class BrokerAddressError extends Error {
  constructor() {
    super('the broker address is not an http(s) address with no path');
    this.name = 'BrokerAddressError';
  }
}

/** The signature the broker verifies (`signingPayload` + Ed25519, base64). */
export function signBrokerRequest(
  privateKeyRaw: Buffer,
  method: string,
  path: string,
  timestampSeconds: string,
  nonce: string,
  rawBody: Buffer
): string {
  if (privateKeyRaw.length !== 32) throw new Error('the broker key is not 32 raw bytes');
  const key = createPrivateKey({
    key: Buffer.concat([PKCS8_PREFIX, privateKeyRaw]),
    format: 'der',
    type: 'pkcs8',
  });
  const payload = Buffer.concat([
    Buffer.from(`${method}\n${path}\n${timestampSeconds}\n${nonce}\n`, 'utf8'),
    rawBody,
  ]);
  return sign(null, payload, key).toString('base64');
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
}

const reasonOf = (body: unknown): unknown => (isRecord(body) ? body['reason'] : undefined);

export function createBrokerDrainClient(options: BrokerDrainOptions): DemoDrainClient {
  let url: URL;
  try {
    url = new URL(options.baseUrl);
  } catch {
    throw new BrokerAddressError();
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.pathname !== '/') {
    throw new BrokerAddressError();
  }
  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  const send = options.fetch ?? globalThis.fetch;
  const nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  const newNonce = options.nonce ?? (() => randomBytes(16).toString('hex'));
  const timeoutMs = options.timeoutMs ?? DEFAULT_BROKER_TIMEOUT_MS;

  async function signedPost(path: string, payload: unknown): Promise<Response | undefined> {
    const rawBody = Buffer.from(JSON.stringify(payload), 'utf8');
    const timestamp = String(nowSeconds());
    const nonce = newNonce();
    const signature = signBrokerRequest(
      options.privateKeyRaw,
      'POST',
      path,
      timestamp,
      nonce,
      rawBody
    );
    try {
      return await send(`${baseUrl}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Broker-Timestamp': timestamp,
          'X-Broker-Nonce': nonce,
          'X-Broker-Signature': signature,
        },
        body: rawBody,
        // A redirect would turn the signed POST into something else: it is a refusal.
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      return undefined;
    }
  }

  const body = (slot: string, hostname: string, promotionId: string) => ({
    slot,
    hostname,
    promotionId,
  });

  return {
    async drain(slot, hostname, promotionId): Promise<DrainReply> {
      if (!SLOT.test(slot)) return 'refused';
      const response = await signedPost('/demo-drain', body(slot, hostname, promotionId));
      if (response === undefined) return 'unanswered';
      const answer = await readJson(response);
      if (response.status === 200) {
        return isRecord(answer) && answer['slot'] === slot && answer['drained'] === true
          ? 'drained'
          : 'refused';
      }
      if (response.status === 503) {
        return isRecord(answer) && answer['drained'] === false ? 'unconfirmed' : 'refused';
      }
      if (response.status === 409) {
        const reason = reasonOf(answer);
        if (reason === 'locked') return 'locked';
        // The slot does not hold this hostname now: the demo has gone.
        if (reason === 'wrong-demo') return 'mismatch';
      }
      // `drained-otherwise`, `drained-by-other`, `held-evidence`, `not-running`, 422 and the rest: final.
      return 'refused';
    },

    async undrain(slot, hostname, promotionId): Promise<UndrainReply> {
      if (!SLOT.test(slot)) return 'refused';
      const response = await signedPost('/demo-undrain', body(slot, hostname, promotionId));
      if (response === undefined) return 'unanswered';
      const answer = await readJson(response);
      if (response.status === 200 && isRecord(answer) && answer['slot'] === slot) {
        if (answer['released'] === true) return 'released';
        if (answer['released'] === false) return 'not-held';
      }
      if (response.status === 409) {
        const reason = reasonOf(answer);
        if (reason === 'locked') return 'locked';
        if (reason === 'wrong-demo') return 'mismatch';
      }
      // A 5xx or an answer that cannot be read is cut short, and sent again until confirmed.
      if (response.status >= 500) return 'unconfirmed';
      return 'refused';
    },
  };
}
