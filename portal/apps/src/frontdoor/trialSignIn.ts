import { createPrivateKey, randomUUID, sign, type KeyObject } from 'node:crypto';
import { SIGNED_OUT_LINKS } from './accountPage.js';
import type { TrialPorts } from './trialRoute.js';
import { NOT_STARTED } from './trialPage.js';

/**
 * The way from the portal into a trial's own admin. The trial's gate sends the browser here with
 * its own host, its slot and the hash of a secret only that browser holds. A signed-in customer
 * whose running trial is at that host is sent back with a short link tied to the hash; anyone else
 * gets no link. See ../../README.md#signing-in-to-a-trial-site.
 */

/** The path the trial gate's `GATE_PORTAL_SIGN_IN_URL` names. */
export const TRIAL_OPEN_PATH = '/trial/open';

/** How long a link lasts: long enough for one redirect. The gate and the adapter cap it at 900. */
export const LINK_LIFETIME_SECONDS = 60;

/** The states in which a trial's site is up for its owner: the database's running states. */
const RUNNING = new Set(['LIVE', 'EXTENDED']);

export interface TrialSignInSettings {
  /** The zone trial sites sit under: a trial is at `<label>.<zone>`. */
  readonly zone: string;
  /** The Ed25519 private key whose public half each demo's description carries. */
  readonly key: KeyObject;
}

/** The PEM key the control plane made. A refusal names nothing from the file. */
export function parseSignInKey(pem: string): KeyObject {
  let key: KeyObject | undefined;
  try {
    key = createPrivateKey(pem);
  } catch {
    key = undefined;
  }
  if (key?.asymmetricKeyType !== 'ed25519') {
    throw new Error('the trial sign-in key file holds no Ed25519 private key');
  }
  return key;
}

export const isRunning = (state: string): boolean => RUNNING.has(state);

/** Where the button goes: the trial's own start route, which carries no token. */
export const trialStartUrl = (label: string, zone: string): string =>
  `https://${label}.${zone}/__gate/start`;

export interface SignInClaims {
  readonly sub: string;
  readonly aud: string;
  readonly host: string;
  readonly iat: number;
  readonly exp: number;
  readonly jti: string;
  readonly tie: string;
}

export function signClaims(key: KeyObject, claims: SignInClaims): string {
  const body = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  return `${body}.${sign(null, Buffer.from(body, 'ascii'), key).toString('base64url')}`;
}

export interface TrialOpenRequest {
  readonly method: string;
  /** The address the identity service verified; undefined when nobody is signed in. */
  readonly verifiedAddress: string | undefined;
  readonly query: URLSearchParams;
}

export interface TrialOpenResponse {
  readonly status: number;
  /** Already-escaped markup; empty on a redirect. */
  readonly body: string;
  readonly location?: string;
  readonly retryAfterSeconds?: number;
}

export interface TrialOpenDeps {
  /** The trial open reads only the address's own trial. */
  readonly ports: Pick<TrialPorts, 'ownTrial'>;
  readonly settings: TrialSignInSettings;
  /** Counts one link for an address; a number is how long to wait instead. */
  readonly limit: (address: string) => number | undefined;
  readonly now?: (() => Date) | undefined;
  /** One line per link signed, with no address and no token. */
  readonly log?: ((line: string) => void) | undefined;
}

const SIGN_IN_REQUIRED =
  '<h1>Log in first.</h1><p>Log in with the email address you used for your trial.</p>' +
  SIGNED_OUT_LINKS;

/** One page for every refusal, so it never says whose a trial is or whether it exists. */
export const TRIAL_OPEN_REFUSED =
  '<h1>We could not open your site.</h1><p>Go back to your trial page and try again.</p>' +
  '<p><a href="/trial">Your trial</a></p>';

const refused: TrialOpenResponse = { status: 403, body: TRIAL_OPEN_REFUSED };

export async function handleTrialOpen(
  request: TrialOpenRequest,
  deps: TrialOpenDeps
): Promise<TrialOpenResponse> {
  if (request.verifiedAddress === undefined) return { status: 401, body: SIGN_IN_REQUIRED };
  if (request.method !== 'GET') return { status: 405, body: '' };
  const site = request.query.get('site') ?? '';
  const slot = request.query.get('slot') ?? '';
  const tie = request.query.get('tie') ?? '';
  if (!/^[0-9]{1,2}$/.test(slot) || !/^[0-9a-f]{64}$/.test(tie)) return refused;

  // The address the database and the demo's description hold is the folded one.
  const address = request.verifiedAddress.toLowerCase();
  const trial = await deps.ports.ownTrial(address);
  if (trial === undefined || trial === NOT_STARTED || !isRunning(trial.state)) {
    return refused;
  }
  // The destination is built from the register's label, never from what was asked for.
  const host = `${trial.label}.${deps.settings.zone}`;
  if (site !== host) return refused;

  const retryAfterSeconds = deps.limit(address);
  if (retryAfterSeconds !== undefined) return { status: 429, body: '', retryAfterSeconds };

  const iat = Math.floor((deps.now?.() ?? new Date()).getTime() / 1000);
  // `slot` came with the request. The demo's adapter signs in only its own owner, and only for
  // its own name, so a wrong slot makes a link that opens nothing: see the README.
  const token = signClaims(deps.settings.key, {
    sub: address,
    aud: `demo-${slot}`,
    host,
    iat,
    exp: iat + LINK_LIFETIME_SECONDS,
    jti: randomUUID(),
    tie,
  });
  deps.log?.('frontdoor.trial_sign_in signed');
  return {
    status: 303,
    body: '',
    location: `https://${host}/__gate/enter?t=${token}`,
  };
}
