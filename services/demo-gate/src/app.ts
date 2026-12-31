import type { IncomingMessage, ServerResponse } from 'node:http';
import type { SlotName } from '@branchleft/ghost-platform-render-core';
import { verifyPassphrase, type Argon2idHash } from './argon2id.js';
import type { AttemptCeiling } from 'ghost-platform-request-guard/dist/index.js';
import {
  newTieSecret,
  readGateCookies,
  readTieSecrets,
  setCookieHeader,
  signCookie,
  tieCookieHeader,
  tieHashOf,
  verifyCookie,
} from './cookie.js';
import { DerivationGateFullError, type DerivationGate } from './derivationGate.js';
import { verifyInvitation, type InvitationClaims } from './invitation.js';
import type { InvitationLedger } from './usedTokens.js';
import {
  arrivalNoticePage,
  ENTER_PATH,
  LOGIN_PATH,
  passphrasePage,
  safeReturnPath,
  START_PATH,
  type ArrivalNotice,
} from './page.js';
import type { CurrentLease, GatedHost } from './slots.js';
import type { SourceResolver } from 'ghost-platform-request-guard/dist/index.js';
import type { TrafficCounterStore } from './trafficCounter.js';
import { FONT_PATH, GATE_FONT, GATE_STYLE_SOURCE } from './style.js';

export const VERIFY_PATH = '/__gate/verify';

/** The query parameter the Ghost image's SSO adapter reads its token from, on any `/ghost/` URL. */
export const ADMIN_ENTRY_PATH = '/ghost/';
export const ADMIN_ENTRY_PARAM = 'bl_break_glass';

/**
 * What a sign-in link needs, kept apart so a gate not given it simply has no
 * sign-in routes. See ../README.md#the-arrival-link.
 */
export interface ArrivalDeps {
  readonly ledger: InvitationLedger;
  /** The portal's address that signs a link, from configuration and never from a request. */
  readonly portalSignInUrl: string;
}

const MAX_BODY_BYTES = 2048;
const MAX_PASSPHRASE_LENGTH = 256;

export interface GateDeps {
  readonly slots: () => Promise<ReadonlyMap<string, GatedHost>>;
  readonly leaseOf: (slot: SlotName) => Promise<CurrentLease>;
  readonly signingKey: Buffer;
  /** Per source, keyed narrow (IPv6 /64, or the IPv4 address). */
  readonly ceiling: AttemptCeiling;
  /**
   * Per source, keyed broad (IPv6 /48, an aggregate over many /64s a single
   * customer is routinely allocated; the same key as `ceiling` on IPv4,
   * where there is no cheaper broader tier). Checked and incremented
   * alongside `ceiling` as a second, independent limit -- never a
   * replacement for it -- so a flood spread across many /64s inside one
   * /48 still exhausts a bucket, not just an uncounted multiplication of
   * them.
   */
  readonly broadCeiling: AttemptCeiling;
  /**
   * Per source, keyed narrow like `ceiling`, and charged only on a request
   * already known to be malformed (a 400 path in `login()`). A well-formed
   * attempt never reads or writes it, so a flood of malformed requests can
   * make further malformed requests from that source 429 but can never refuse
   * or charge a valid login. Malformed requests are otherwise free; this
   * bucket is what bounds them.
   */
  readonly malformedCeiling: AttemptCeiling;
  /**
   * Caps derivations in flight at once, across every source together --
   * the per-source ceilings above bound one source's rate, not how many
   * distinct sources can be mid-derivation at the same time.
   */
  readonly derivationGate: DerivationGate;
  readonly sources: SourceResolver;
  readonly cookieTtlSeconds: number;
  /**
   * Verified against when the host names no slot, the slot has no lease, or
   * the lease's `hashId` does not name the hash actually in hand, so a
   * guess costs the same whether or not there was anything real to guess.
   */
  readonly decoyHash: Argon2idHash;
  readonly nowMs: () => number;
  readonly log: (line: string) => void;
  /**
   * Optional: absent in any deployment that has not set
   * `GATE_TRAFFIC_COUNTER_DIR`. `services/broker`'s pre-stop check reads
   * this counter and fails closed (refuses to stop the old colour) when it
   * finds nothing, so an operator who has not wired this up gets a broker
   * that never permits a stop -- never one that silently skips the check.
   */
  readonly trafficCounter?: TrafficCounterStore;
  /** Absent: `/__gate/start` and `/__gate/enter` answer 404, and the passphrase form is the only way in. */
  readonly arrival?: ArrivalDeps;
  /**
   * The portal's "Your trial" address, from configuration and never from a
   * request. Absent: the arrival notices render as they always have.
   */
  readonly trialPageUrl?: string;
}

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

const COMMON_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex, nofollow',
  'X-Content-Type-Options': 'nosniff',
};

/** The font is public and cacheable; it carries no visitor's data. Its headers override COMMON_HEADERS' no-store. */
const FONT_HEADERS: Record<string, string> = {
  'Content-Type': 'font/woff2',
  'Cache-Control': 'public, max-age=86400',
};

export const PAGE_HEADERS: Record<string, string> = {
  'Content-Type': 'text/html; charset=utf-8',
  'Content-Security-Policy': `default-src 'none'; style-src ${GATE_STYLE_SOURCE}; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
  'Referrer-Policy': 'no-referrer',
};

function send(
  res: ServerResponse,
  status: number,
  body: string | Buffer = '',
  headers: Record<string, string> = {}
): void {
  res.writeHead(status, { ...COMMON_HEADERS, ...headers });
  res.end(body);
}

function hostOf(req: IncomingMessage): string | null {
  const raw = req.headers.host;
  if (!raw) return null;
  // Drops a port. An IPv6 literal host is not a demo hostname, so it simply
  // fails the lookup that follows.
  return raw.toLowerCase().replace(/:\d+$/, '');
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

async function readBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function currentLease(deps: GateDeps, slot: SlotName): Promise<CurrentLease | null> {
  try {
    return await deps.leaseOf(slot);
  } catch {
    return null;
  }
}

/**
 * The hash `login()` derives against: the slot's real hash only when
 * `tied` (the lease record's `hashId` matches it), the decoy in every
 * other case -- an unknown host, no lease, or an untied pair, including
 * mid-recycle. Exported and pure so a test can assert the selection
 * directly, rather than only the eventual HTTP status, which looks
 * identical whether the decoy was actually derived against or the
 * derivation was skipped outright.
 */
export function selectVerificationHash(
  gated: GatedHost | undefined,
  tied: boolean,
  decoyHash: Argon2idHash
): Argon2idHash {
  return tied && gated !== undefined ? gated.hash : decoyHash;
}

async function verify(deps: GateDeps, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const returnPath = safeReturnPath(headerValue(req.headers['x-forwarded-uri']));
  const deny = (): void => send(res, 401, passphrasePage(returnPath, null), PAGE_HEADERS);

  const host = hostOf(req);
  const gated = host === null ? undefined : (await deps.slots()).get(host);
  // An unknown host names no slot, so there is nothing to prompt for: a trial
  // that has ended (or never was) answers 404, not the passphrase page.
  if (!gated) return send(res, 404);

  const nowSeconds = Math.floor(deps.nowMs() / 1000);
  const claims = readGateCookies(req.headers.cookie)
    .map((value) => verifyCookie(deps.signingKey, value, nowSeconds))
    .flatMap((verdict) => (verdict.ok && verdict.claim.slot === gated.slot ? [verdict.claim] : []));
  if (claims.length === 0) return deny();

  // The lease is read on every request and never cached: the instant the
  // broker records a new lease, every cookie issued against the old one
  // stops admitting.
  const current = await currentLease(deps, gated.slot);
  if (current === null || !claims.some((claim) => claim.lease === current.lease)) return deny();

  // The slot is the one the host name maps to in the slots file -- never a
  // value the request sent. A cookie made for another host's slot fails the
  // claim check above, so it cannot reach this line with a different slot.
  send(res, 200, '', { 'X-Demo-Slot': gated.slot });
  // After the response, never before it (F10's own ordering reason,
  // applied here): a crash between these two lines undercounts a real
  // admitted request rather than counting one Caddy never actually
  // proxied, and undercounting is the safe direction for a check that
  // exists to refuse a stop until it sees the count move.
  if (deps.trafficCounter) {
    await deps.trafficCounter.increment(gated.slot);
  }
}

/**
 * Answers a malformed login with 400, charged to the malformed bucket for its
 * source. Once that bucket is spent the answer is 429 instead, so a flood of
 * malformed POSTs is bounded while the login ceilings are never touched.
 */
function refuseMalformed(deps: GateDeps, res: ServerResponse, source: string): void {
  const verdict = deps.malformedCeiling.attempt(source, deps.nowMs());
  if (verdict.allowed) return send(res, 400);
  return send(res, 429, passphrasePage('/', 'DEMO_GATE_TOO_MANY_ATTEMPTS'), {
    ...PAGE_HEADERS,
    'Retry-After': String(verdict.retryAfterSeconds),
  });
}

async function login(deps: GateDeps, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const source = deps.sources.resolve(req.socket.remoteAddress, req.headers['x-forwarded-for']);
  const broadSource = deps.sources.resolveBroad(
    req.socket.remoteAddress,
    req.headers['x-forwarded-for']
  );
  if (source === null || broadSource === null) {
    deps.log('refused a login whose source could not be established');
    return send(res, 403);
  }

  const contentType = headerValue(req.headers['content-type']) ?? '';
  const body =
    contentType.split(';')[0]?.trim().toLowerCase() === 'application/x-www-form-urlencoded'
      ? await readBody(req)
      : null;
  if (body === null) return refuseMalformed(deps, res, source);
  const form = new URLSearchParams(body);
  const passphrase = form.get('passphrase') ?? '';
  const returnPath = safeReturnPath(form.get('r'));
  if (passphrase.length === 0 || passphrase.length > MAX_PASSPHRASE_LENGTH) {
    return refuseMalformed(deps, res, source);
  }

  const attemptedAt = deps.nowMs();
  // Peeked, not charged: a request either tier would refuse must cost
  // neither one anything, and must not create a new /64 entry in the
  // narrow table just because the /48 tier was going to refuse it anyway
  // -- checking without charging first is what stops that. Only once both
  // agree to admit is the attempt actually recorded, on both together.
  // See ../../request-guard/README.md#peek-and-the-reclaim-sweep.
  const narrowPeek = deps.ceiling.peek(source, attemptedAt);
  const broadPeek = deps.broadCeiling.peek(broadSource, attemptedAt);
  if (!narrowPeek.allowed || !broadPeek.allowed) {
    const retryAfterSeconds = Math.max(
      narrowPeek.allowed ? 0 : narrowPeek.retryAfterSeconds,
      broadPeek.allowed ? 0 : broadPeek.retryAfterSeconds
    );
    return send(res, 429, passphrasePage('/', 'DEMO_GATE_TOO_MANY_ATTEMPTS'), {
      ...PAGE_HEADERS,
      'Retry-After': String(retryAfterSeconds),
    });
  }
  deps.ceiling.attempt(source, attemptedAt);
  deps.broadCeiling.attempt(broadSource, attemptedAt);

  const host = hostOf(req);
  const gated = host === null ? undefined : (await deps.slots()).get(host);
  const current = gated ? await currentLease(deps, gated.slot) : null;
  // The slots file (the hash) and a slot's lease record are two files the
  // broker writes independently, at different moments, with no shared
  // transaction between the two writes. Reading them a moment apart can
  // therefore surface a hash and a lease from two different tenancies --
  // the recycle race render-core/src/lease.ts's contract exists to close.
  // `hashId` is how a lease record ties itself to the one hash the broker
  // wrote it alongside; admitting only when the two agree is correct
  // regardless of which file the broker happens to write first, or how
  // these two reads land relative to either write -- unlike trusting a
  // read order, which only holds if the broker's write order does too.
  const tied = gated !== undefined && current !== null && current.hashId === gated.hashId;

  // Always exactly one derivation: against the slot's hash when the lease
  // just read is tied to it, against the decoy otherwise -- an untied pair
  // is refused the same as no lease at all, never derived against, and its
  // timing must not tell the two cases apart. Routed through the
  // derivation gate so a flood of distinct sources -- none of which trips
  // its own per-source ceiling -- cannot pile up unbounded concurrent
  // derivations; past the gate's own queue, refused rather than deriving.
  const hashToVerify = selectVerificationHash(gated, tied, deps.decoyHash);
  let matched: boolean;
  try {
    matched = await deps.derivationGate.run(() => verifyPassphrase(passphrase, hashToVerify));
  } catch (err) {
    if (err instanceof DerivationGateFullError) {
      // Not the visitor's fault: the gate ran out of capacity, not them out
      // of guesses. The attempt already recorded above is given back
      // rather than left to count against a ceiling it never really used.
      deps.ceiling.refund(source);
      deps.broadCeiling.refund(broadSource);
      return send(res, 503, '', { 'Retry-After': '1' });
    }
    throw err;
  }

  if (gated === undefined || current === null || !tied || !matched) {
    return send(res, 401, passphrasePage(returnPath, 'DEMO_GATE_WRONG_PASSPHRASE'), PAGE_HEADERS);
  }

  const exp = Math.floor(deps.nowMs() / 1000) + deps.cookieTtlSeconds;
  const cookie = signCookie(deps.signingKey, { slot: gated.slot, lease: current.lease, exp });
  send(res, 303, '', {
    Location: returnPath,
    'Set-Cookie': setCookieHeader(cookie, deps.cookieTtlSeconds),
  });
}

type Refusal = {
  readonly ok: false;
  readonly status: number;
  readonly notice: ArrivalNotice;
  /** Whether the attempt counts against the source's malformed ceiling. */
  readonly charge: boolean;
  /** The host has no arrival key: the route answers as if it were off, a bare 404. */
  readonly absent?: true;
};
type Admission =
  | {
      readonly ok: true;
      readonly claims: InvitationClaims;
      readonly gated: GatedHost;
      readonly current: CurrentLease;
    }
  | Refusal;

const refuse = (status: number, notice: ArrivalNotice, charge: boolean): Refusal => ({
  ok: false,
  status,
  notice,
  charge,
});

/**
 * Everything that must hold before a link is spent, in the order that matters:
 * the link is genuine and for this host, this browser is the one it was made
 * for, it is unused, and the slot has a lease. Nothing here records anything.
 */
async function admission(
  deps: GateDeps,
  arrival: ArrivalDeps,
  req: IncomingMessage,
  token: string
): Promise<Admission> {
  const host = hostOf(req);
  const gated = host === null ? undefined : (await deps.slots()).get(host);
  if (host === null || gated === undefined) return refuse(401, 'DEMO_ARRIVAL_LINK_INVALID', true);
  if (gated.arrivalKey === undefined) {
    return { ...refuse(404, 'DEMO_ARRIVAL_LINK_INVALID', false), absent: true };
  }

  const nowSeconds = Math.floor(deps.nowMs() / 1000);
  const verdict = verifyInvitation(gated.arrivalKey, token, host, nowSeconds);
  if (!verdict.ok) {
    deps.log(`arrival refused: ${verdict.reason}`);
    return refuse(
      401,
      verdict.reason === 'expired' ? 'DEMO_ARRIVAL_LINK_EXPIRED' : 'DEMO_ARRIVAL_LINK_INVALID',
      true
    );
  }
  const tied = readTieSecrets(req.headers.cookie).some(
    (secret) => tieHashOf(secret) === verdict.claims.tie
  );
  if (!tied) {
    deps.log('arrival refused: another browser');
    return refuse(401, 'DEMO_ARRIVAL_LINK_INVALID', true);
  }
  if (await arrival.ledger.isUsed(verdict.claims.jti)) {
    deps.log('arrival refused: used');
    return refuse(410, 'DEMO_ARRIVAL_LINK_USED', false);
  }

  const current = await currentLease(deps, gated.slot);
  if (current === null) {
    deps.log('arrival refused: no lease');
    return refuse(401, 'DEMO_ARRIVAL_LINK_INVALID', false);
  }
  return { ok: true, claims: verdict.claims, gated, current };
}

function refuseArrival(
  deps: GateDeps,
  res: ServerResponse,
  source: string,
  refusal: Refusal
): void {
  if (refusal.absent) return send(res, 404);
  if (refusal.charge) {
    const verdict = deps.malformedCeiling.attempt(source, deps.nowMs());
    if (!verdict.allowed) {
      return send(res, 429, arrivalNoticePage('DEMO_ARRIVAL_TOO_MANY_ATTEMPTS'), {
        ...PAGE_HEADERS,
        'Retry-After': String(verdict.retryAfterSeconds),
      });
    }
  }
  send(res, refusal.status, arrivalNoticePage(refusal.notice, deps.trialPageUrl), PAGE_HEADERS);
}

/**
 * Where a sign-in begins: this browser gets a secret, and goes to the portal
 * with the secret's hash and this trial's own host and slot. It admits nobody,
 * so it needs no passphrase; the portal decides who gets a link.
 */
async function start(
  deps: GateDeps,
  arrival: ArrivalDeps,
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  const host = hostOf(req);
  const gated = host === null ? undefined : (await deps.slots()).get(host);
  if (gated === undefined || gated.arrivalKey === undefined) return send(res, 404);
  // Reused while it lasts, so a second tab does not break the first.
  const secret = readTieSecrets(req.headers.cookie)[0] ?? newTieSecret();
  const to = new URL(arrival.portalSignInUrl);
  to.searchParams.set('site', gated.host);
  to.searchParams.set('slot', gated.slot);
  to.searchParams.set('tie', tieHashOf(secret));
  send(res, 303, '', {
    Location: to.href,
    'Referrer-Policy': 'no-referrer',
    'Set-Cookie': tieCookieHeader(secret),
  });
}

async function enter(
  deps: GateDeps,
  arrival: ArrivalDeps,
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  const source = deps.sources.resolve(req.socket.remoteAddress, req.headers['x-forwarded-for']);
  if (source === null) {
    deps.log('refused an arrival whose source could not be established');
    return send(res, 403);
  }

  const token = new URLSearchParams((req.url ?? '').split('?')[1] ?? '').get('t') ?? '';
  const verdict = await admission(deps, arrival, req, token);
  if (!verdict.ok) return refuseArrival(deps, res, source, verdict);

  // The one place a link is spent, after every other check and before the
  // cookie. `consume` answers true to exactly one of any number of requests
  // carrying the same token.
  const nowSeconds = Math.floor(deps.nowMs() / 1000);
  if (!(await arrival.ledger.consume(verdict.claims.jti, verdict.claims.exp, nowSeconds))) {
    deps.log('arrival refused: used');
    return send(
      res,
      410,
      arrivalNoticePage('DEMO_ARRIVAL_LINK_USED', deps.trialPageUrl),
      PAGE_HEADERS
    );
  }
  const cookie = signCookie(deps.signingKey, {
    slot: verdict.gated.slot,
    lease: verdict.current.lease,
    exp: nowSeconds + deps.cookieTtlSeconds,
  });
  deps.log('arrival admitted');
  send(res, 303, '', {
    Location: `${ADMIN_ENTRY_PATH}?${ADMIN_ENTRY_PARAM}=${encodeURIComponent(token)}`,
    'Referrer-Policy': 'no-referrer',
    'Set-Cookie': setCookieHeader(cookie, deps.cookieTtlSeconds),
  });
}

/**
 * Every failure path answers with a non-2xx status, and an unexpected throw
 * becomes a 500, so the edge's forward_auth -- which admits only on 2xx --
 * denies on any error rather than on a chosen subset of them.
 */
export function createGateHandler(deps: GateDeps): Handler {
  return async (req, res) => {
    try {
      const path = (req.url ?? '').split('?')[0];
      if (path === VERIFY_PATH && (req.method === 'GET' || req.method === 'HEAD')) {
        return await verify(deps, req, res);
      }
      if (path === FONT_PATH && (req.method === 'GET' || req.method === 'HEAD')) {
        return send(res, 200, GATE_FONT, FONT_HEADERS);
      }
      if (path === LOGIN_PATH && req.method === 'POST') {
        return await login(deps, req, res);
      }
      // GET only: a HEAD from a previewer must neither set a secret nor spend a link.
      if (deps.arrival !== undefined && req.method === 'GET') {
        if (path === START_PATH) return await start(deps, deps.arrival, req, res);
        if (path === ENTER_PATH) return await enter(deps, deps.arrival, req, res);
      }
      send(res, 404);
    } catch (err) {
      deps.log(`gate error: ${(err as Error).name}: ${(err as Error).message}`);
      if (!res.headersSent) send(res, 500);
      else res.destroy();
    }
  };
}
