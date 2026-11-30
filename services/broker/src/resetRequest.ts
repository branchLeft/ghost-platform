/**
 * Builds and sends the signed `POST /reset` an operator sends to reset a slot
 * (the broker's `handleReset`). The signed bytes are the raw JSON body, the same
 * scheme `reconcileRequest.ts` uses, and the slot is checked with render-core's
 * `validateSlotName`, the shape check the broker itself runs before its
 * closed-set check, so a malformed slot never reaches the network.
 */
import { randomBytes } from 'node:crypto';
import { validateSlotName, type SlotName } from '@branchleft/ghost-platform-render-core';
import { signRequest } from './signing.js';

/** The shape of `process.env`, which this takes as its input. */
type ProcessEnv = Readonly<Record<string, string | undefined>>;

export const RESET_PATH = '/reset';

export interface SignedResetArgs {
  readonly slot: string;
  readonly privateKeyRaw: Buffer;
  readonly nowSeconds?: number;
  readonly nonce?: string;
}

export interface SignedReset {
  readonly body: Buffer;
  readonly headers: Readonly<Record<string, string>>;
}

export function signedResetRequest(args: SignedResetArgs): SignedReset {
  const slot: SlotName = validateSlotName(args.slot);
  const body = Buffer.from(JSON.stringify({ slot }), 'utf8');
  const timestamp = String(args.nowSeconds ?? Math.floor(Date.now() / 1000));
  const nonce = args.nonce ?? randomBytes(16).toString('hex');
  const signature = signRequest(args.privateKeyRaw, 'POST', RESET_PATH, timestamp, nonce, body);
  return {
    body,
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': String(body.length),
      'X-Broker-Timestamp': timestamp,
      'X-Broker-Nonce': nonce,
      'X-Broker-Signature': signature,
    },
  };
}

export interface ResetCliInput {
  readonly baseUrl: string;
  readonly privateKeyPath: string;
  readonly slot: string;
}

/**
 * Reads the CLI's environment, refusing anything missing or malformed with a
 * message that names the variable. Runs before any file or network access.
 */
export function resetCliInput(env: ProcessEnv): ResetCliInput {
  const baseUrl = requiredEnv(env, 'BROKER_BASE_URL');
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error(`BROKER_BASE_URL is not a URL: "${baseUrl}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`BROKER_BASE_URL must be http or https: "${baseUrl}"`);
  }
  const privateKeyPath = requiredEnv(env, 'PUSH_KEY_PATH');
  const slot = requiredEnv(env, 'SLOT');
  try {
    validateSlotName(slot);
  } catch {
    throw new Error(`SLOT is not a valid slot name: "${slot}"`);
  }
  return { baseUrl: baseUrl.replace(/\/+$/, ''), privateKeyPath, slot };
}

function requiredEnv(env: ProcessEnv, name: string): string {
  const value = env[name];
  if (value === undefined || value === '') {
    throw new Error(`${name} is not set`);
  }
  return value;
}

/**
 * Sends the signed reset to `input.baseUrl` and returns what the broker said.
 * Redirects are not followed (a 3xx would turn the signed POST into something
 * else), and the call has a 15 minute ceiling, the same as `/reconcile`.
 */
export async function sendSignedReset(
  input: ResetCliInput,
  privateKeyRaw: Buffer,
  send: typeof fetch = fetch
): Promise<{ readonly status: number; readonly body: string }> {
  const { body, headers } = signedResetRequest({ slot: input.slot, privateKeyRaw });
  const response = await send(`${input.baseUrl}${RESET_PATH}`, {
    method: 'POST',
    body,
    headers,
    redirect: 'manual',
    signal: AbortSignal.timeout(15 * 60 * 1000),
  });
  return { status: response.status, body: await response.text() };
}

/** Exit 0 only on a 2xx answer, the same rule `/reset` callers use. */
export function resetExitCode(status: number): 0 | 1 {
  return status >= 200 && status < 300 ? 0 : 1;
}
