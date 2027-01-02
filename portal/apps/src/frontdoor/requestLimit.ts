import { createHmac, randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { BlockList } from 'node:net';
import {
  createAttemptCeiling,
  createSourceResolver,
} from 'ghost-platform-request-guard/dist/index.js';

/**
 * How often the front door does what a visitor asks, in one day: links sent to one
 * address, requests for an account from one place, and sign-ups from one place or one
 * email domain. The README's "Limiting requests on the front door" has the reasons.
 */
export const DAY_MS = 24 * 60 * 60 * 1000;
export const ACCOUNTS_PER_ADDRESS = 3;
export const ACCOUNTS_PER_SOURCE = 20;
/** An IPv6 /48 may ask this many times, whichever /64 in it asks. */
export const ACCOUNTS_PER_BROAD_SOURCE = 200;
/**
 * A sign-up nobody approves holds its place for 30 days, so any one of these three, met every
 * day, must stay under the number of places.
 */
export const SIGNUPS_PER_SOURCE = 10;
export const SIGNUPS_PER_BROAD_SOURCE = 15;
export const SIGNUPS_PER_DOMAIN = 10;
/** What each count remembers; past this the oldest is forgotten and no visitor is refused. */
export const LIMIT_TABLE_SIZE = 100_000;

const UNRESOLVED = 'unresolved';

/** Mail services anybody can have an address at, so one of their domains is not one group of people. */
const SHARED_MAIL = new Set(
  (
    'gmail.com googlemail.com outlook.com hotmail.com hotmail.co.uk live.com live.co.uk msn.com ' +
    'yahoo.com yahoo.co.uk ymail.com icloud.com me.com mac.com aol.com proton.me protonmail.com ' +
    'pm.me btinternet.com sky.com talktalk.net virginmedia.com ntlworld.com zoho.com gmx.com ' +
    'gmx.co.uk mail.com fastmail.com tutanota.com tuta.com hey.com'
  ).split(' ')
);

/** Labels under a country's domain that are not a name anybody owns, as in `example.co.uk`. */
const SECOND_LEVEL = new Set('ac co com edu gov ltd me net nhs org plc sch'.split(' '));

/**
 * The domain a sign-up counts under, or undefined for a shared mail service. Names under
 * one owned domain count together, or an owner of one could use a new one every time.
 */
export function countedDomain(address: string): string | undefined {
  const domain = address.slice(address.lastIndexOf('@') + 1).toLowerCase();
  if (SHARED_MAIL.has(domain)) return undefined;
  const labels = domain.split('.');
  const last = labels.at(-1) ?? '';
  const country = last.length === 2 && SECOND_LEVEL.has(labels.at(-2) ?? '');
  return labels.slice(country ? -3 : -2).join('.');
}

/**
 * One inbox, however its case is written: for Gmail and googlemail.com the dots in the name are
 * folded too. A `+tag` is part of the address, so `person+tag@` is its own inbox.
 */
export function countedInbox(address: string): string {
  const at = address.lastIndexOf('@');
  const domain = address.slice(at + 1).toLowerCase();
  const name = address.slice(0, at).toLowerCase();
  const gmail = domain === 'gmail.com' || domain === 'googlemail.com';
  return gmail ? `${name.replaceAll('.', '')}@gmail.com` : `${name}@${domain}`;
}

/** Too many from this place, or this domain; when to come back. */
export interface TooMany {
  readonly retryAfterSeconds: number;
}

/** Something counted and allowed. `giveBack` is for when nothing came of it. */
export interface Counted {
  giveBack(): void;
}

/** A counted request is stored; `skip`, an address that was sent enough today, gets the same answer. */
export type AccountVerdict = Counted | 'skip' | TooMany;

export interface RequestLimits {
  account(request: IncomingMessage, address: string, nowMs: number): AccountVerdict;
  signup(request: IncomingMessage, address: string, nowMs: number): Counted | TooMany;
}

export function createRequestLimits(options: {
  readonly trustedProxies: BlockList;
}): RequestLimits {
  const resolver = createSourceResolver(options.trustedProxies);
  // Addresses are remembered only under a key this process makes and never writes down.
  const secret = randomBytes(32);
  const hidden = (value: string): string =>
    createHmac('sha256', secret).update(value).digest('base64url');
  const perDay = (limit: number) =>
    createAttemptCeiling({
      limit,
      windowMs: DAY_MS,
      maxSources: LIMIT_TABLE_SIZE,
      onFull: 'evict-oldest',
    });
  type Count = readonly [ceiling: ReturnType<typeof perDay>, key: string];

  const sources = (limit: number, broadLimit: number) => {
    const narrow = perDay(limit);
    const broad = perDay(broadLimit);
    return (request: IncomingMessage): Count[] => {
      const peer = request.socket.remoteAddress;
      const forwarded = request.headers['x-forwarded-for'];
      const key = resolver.resolve(peer, forwarded) ?? UNRESOLVED;
      const wide = resolver.resolveBroad(peer, forwarded);
      return wide === null || wide === key
        ? [[narrow, key]]
        : [
            [narrow, key],
            [broad, wide],
          ];
    };
  };

  /** Counts against all of them or none, so a refusal by one never spends another's. */
  const count = (counts: readonly Count[], nowMs: number): Counted | TooMany => {
    let retryAfterSeconds = 0;
    for (const [ceiling, key] of counts) {
      const verdict = ceiling.peek(key, nowMs);
      if (!verdict.allowed) {
        retryAfterSeconds = Math.max(retryAfterSeconds, verdict.retryAfterSeconds);
      }
    }
    if (retryAfterSeconds > 0) return { retryAfterSeconds };
    for (const [ceiling, key] of counts) ceiling.attempt(key, nowMs);
    return {
      giveBack: () => {
        for (const [ceiling, key] of counts) ceiling.refund(key);
      },
    };
  };

  const accountSources = sources(ACCOUNTS_PER_SOURCE, ACCOUNTS_PER_BROAD_SOURCE);
  const accountAddresses = perDay(ACCOUNTS_PER_ADDRESS);
  const signupSources = sources(SIGNUPS_PER_SOURCE, SIGNUPS_PER_BROAD_SOURCE);
  const signupDomains = perDay(SIGNUPS_PER_DOMAIN);

  return {
    account(request, address, nowMs) {
      const source = count(accountSources(request), nowMs);
      if ('retryAfterSeconds' in source) return source;
      const inbox = hidden(countedInbox(address));
      // Only the address gets its try back: its sender did ask, and stays counted.
      return accountAddresses.attempt(inbox, nowMs).allowed
        ? { giveBack: () => accountAddresses.refund(inbox) }
        : 'skip';
    },
    signup(request, address, nowMs) {
      const counts = signupSources(request);
      // One inbox at a shared mail service is counted on its own, whatever `+` tags it is asked by.
      counts.push([signupDomains, hidden(countedDomain(address) ?? countedInbox(address))]);
      return count(counts, nowMs);
    },
  };
}
