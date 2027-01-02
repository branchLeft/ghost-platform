import { readdirSync, readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SignupCapacityError, TenantNameTakenError } from 'ghost-platform-portal-data/prospect';
import { parseTrustedProxies } from 'ghost-platform-request-guard/dist/index.js';
import { handleAccount } from '../src/frontdoor/accountRoute.js';
import * as account from '../src/frontdoor/accountRoute.js';
import * as limit from '../src/frontdoor/requestLimit.js';
import {
  ACCOUNTS_PER_ADDRESS,
  ACCOUNTS_PER_BROAD_SOURCE,
  ACCOUNTS_PER_SOURCE,
  countedDomain,
  countedInbox,
  createRequestLimits,
  DAY_MS,
  SIGNUPS_PER_BROAD_SOURCE,
  SIGNUPS_PER_DOMAIN,
  SIGNUPS_PER_SOURCE,
  type AccountVerdict,
  type RequestLimits,
} from '../src/frontdoor/requestLimit.js';
import { handleSignup } from '../src/frontdoor/signupRoute.js';
import * as signup from '../src/frontdoor/signupRoute.js';
import { clearMutants, importSabotaged } from './sourceSabotage.js';

// How often one place, one address and one email domain may ask in a day.

const EDGE = '192.0.2.250';
const SOURCE = 'frontdoor/requestLimit.ts';

/** A request the edge passed on for this client. */
const from = (client: string): IncomingMessage =>
  ({
    socket: { remoteAddress: EDGE },
    headers: { 'x-forwarded-for': client },
  }) as unknown as IncomingMessage;
const place = (n: number): string => `198.51.${String(Math.floor(n / 250))}.${String(n % 250)}`;
const build = (create = createRequestLimits): RequestLimits =>
  create({ trustedProxies: parseTrustedProxies(EDGE) });

/** A counted request reads as `store`, which is what the route does with it. */
const plain = (verdict: AccountVerdict) =>
  typeof verdict === 'object' && 'giveBack' in verdict ? 'store' : verdict;
/** The nth /64 of one /48. */
const inOne48 = (n: number): string => `2001:db8:1:${n.toString(16)}::1`;

/** Asks `times` times, each from a new place, and returns the answers. */
const askFor = (limits: RequestLimits, address: string, times: number, start = 0, now = 0) =>
  Array.from({ length: times }, (_, n) =>
    plain(limits.account(from(place(start + n)), address, now))
  );

beforeAll(clearMutants);
afterAll(clearMutants);

describe('asking for an account', () => {
  it('skips an address that was sent enough today, wherever it is asked from', () => {
    const limits = build();
    const enough = Array.from({ length: ACCOUNTS_PER_ADDRESS }, () => 'store');
    expect(askFor(limits, 'reader@example.test', ACCOUNTS_PER_ADDRESS)).toEqual(enough);
    expect(askFor(limits, 'reader@example.test', 1, 100)).toEqual(['skip']);
    expect(askFor(limits, 'other@example.test', 1, 100)).toEqual(['store']);
    expect(askFor(limits, 'reader@example.test', 1, 200, DAY_MS - 1)).toEqual(['skip']);
    expect(askFor(limits, 'reader@example.test', 1, 200, DAY_MS)).toEqual(['store']);
  });

  it('counts one address once, however its case is written', () => {
    const limits = build();
    askFor(limits, 'reader@example.test', ACCOUNTS_PER_ADDRESS);
    expect(askFor(limits, 'READER@Example.test', 1, 100)).toEqual(['skip']);
    expect(countedInbox('first.last@example.test')).toBe('first.last@example.test');
  });

  it('counts a +tag address as its own inbox, apart from the base address', () => {
    const limits = build();
    askFor(limits, 'reader@example.test', ACCOUNTS_PER_ADDRESS);
    expect(askFor(limits, 'reader+news@example.test', 1, 100)).toEqual(['store']);
    expect(countedInbox('person+tag@example.test')).toBe('person+tag@example.test');
    expect(countedInbox('person@example.test')).toBe('person@example.test');
  });

  it('still folds Gmail dots and googlemail.com into one inbox', () => {
    expect(countedInbox('r.e.a.d.e.r+x@googlemail.com')).toBe('reader+x@gmail.com');
    expect(countedInbox('Reader@GoogleMail.com')).toBe('reader@gmail.com');
  });

  it('turns one place away past its limit, and still serves another', () => {
    const limits = build();
    for (let n = 0; n < ACCOUNTS_PER_SOURCE; n += 1) {
      const verdict = limits.account(from('198.51.100.1'), `r${String(n)}@example.test`, 0);
      expect(plain(verdict)).toBe('store');
    }
    expect(limits.account(from('198.51.100.1'), 'last@example.test', 1000)).toEqual({
      retryAfterSeconds: DAY_MS / 1000 - 1,
    });
    // Being turned away did not use up one of the address's own.
    expect(askFor(limits, 'last@example.test', ACCOUNTS_PER_ADDRESS)).not.toContain('skip');
  });

  it('counts a whole IPv6 /48 too, so a new /64 each time does not get by', () => {
    const limits = build();
    const answers = Array.from({ length: ACCOUNTS_PER_BROAD_SOURCE + 1 }, (_, n) =>
      plain(limits.account(from(inOne48(n)), `r${String(n)}@example.test`, 0))
    );
    expect(answers.pop()).toEqual({ retryAfterSeconds: DAY_MS / 1000 });
    expect(new Set(answers)).toEqual(new Set(['store']));
  });

  it('gives an address its try back when the request could not be stored', async () => {
    const limits = build();
    const ask = (requestAccount: () => Promise<void>) =>
      handleAccount(
        {
          method: 'POST',
          fields: { address: 'reader@example.test', given_name: 'GIVEN', family_name: 'FAMILY' },
        },
        {
          ports: { requestAccount },
          accepts: () => true,
          limit: (address) => limits.account(from('198.51.100.1'), address, 0),
          wait: () => Promise.resolve(),
        }
      );
    for (let n = 0; n < ACCOUNTS_PER_ADDRESS; n += 1) {
      await expect(ask(() => Promise.reject(new Error('database down')))).rejects.toThrow();
    }
    for (let n = 0; n < ACCOUNTS_PER_ADDRESS; n += 1) await ask(() => Promise.resolve());
    // All its tries were there again, and no more than those.
    expect(askFor(limits, 'reader@example.test', 1)).toEqual(['skip']);
  });

  it('answers an address past its limit exactly as any other, and stores nothing', async () => {
    const run = async (verdict: AccountVerdict) => {
      const asked: unknown[] = [];
      const waited: number[] = [];
      const answer = await handleAccount(
        {
          method: 'POST',
          fields: { address: 'reader@example.test', given_name: 'GIVEN', family_name: 'FAMILY' },
        },
        {
          ports: { requestAccount: (row) => Promise.resolve(void asked.push(row)) },
          accepts: () => true,
          limit: () => verdict,
          wait: (ms) => Promise.resolve(waited.push(ms)),
        }
      );
      return { asked, seen: { answer, waited } };
    };
    const [stored, skipped] = [await run({ giveBack: () => undefined }), await run('skip')];
    expect(skipped.seen).toEqual(stored.seen);
    expect(stored.asked).toHaveLength(1);
    expect(stored.asked[0]).toBeDefined();
    expect(skipped.asked).toEqual([undefined]);
  });
});

describe('signing up', () => {
  const signUpFrom = (limits: RequestLimits, address: string, places: number[]) =>
    places.map((n) => 'giveBack' in limits.signup(from(place(n)), address, 0));
  const range = (count: number, start = 0) => Array.from({ length: count }, (_, n) => start + n);

  it('turns one place away past its limit, and still serves another', () => {
    const limits = build();
    for (let n = 0; n < SIGNUPS_PER_SOURCE; n += 1) {
      const address = `editor@paper${String(n)}.example`;
      expect('giveBack' in limits.signup(from('198.51.100.1'), address, 0)).toBe(true);
    }
    const refused = limits.signup(from('198.51.100.1'), 'editor@last.example', 0);
    expect(refused).toEqual({ retryAfterSeconds: DAY_MS / 1000 });
    expect(signUpFrom(limits, 'editor@last.example', [7])).toEqual([true]);
  });

  it('turns one email domain away past its limit, its sub-domains included', () => {
    const limits = build();
    for (const n of range(SIGNUPS_PER_DOMAIN)) {
      expect(signUpFrom(limits, `a@s${String(n)}.paper.example`, [n])).toEqual([true]);
    }
    expect(signUpFrom(limits, 'editor@paper.example', [100])).toEqual([false]);
    expect(signUpFrom(limits, 'editor@another.example', [100])).toEqual([true]);
  });

  it('counts a shared mail service by inbox, never as one domain; a +tag is its own inbox', () => {
    const limits = build();
    for (const n of range(SIGNUPS_PER_DOMAIN)) {
      expect(signUpFrom(limits, `some.body+${String(n)}@gmail.com`, [n])).toEqual([true]);
    }
    for (const n of range(SIGNUPS_PER_DOMAIN)) {
      expect(signUpFrom(limits, 's.o.m.e.b.o.d.y@gmail.com', [200 + n])).toEqual([true]);
    }
    expect(signUpFrom(limits, 'somebody@gmail.com', [300])).toEqual([false]);
    expect(signUpFrom(limits, 'another@gmail.com', [300])).toEqual([true]);
  });

  it('leaves places free although one place or one domain signs up all it may, every day', () => {
    // The newest migration that states each number is the one in force.
    const folder = new URL('../../data/drizzle/', import.meta.url);
    const newest = (pattern: RegExp): number =>
      readdirSync(folder)
        .filter((name) => name.endsWith('.sql'))
        .sort()
        .flatMap((name) => pattern.exec(readFileSync(new URL(name, folder), 'utf8'))?.[1] ?? [])
        .map(Number)
        .at(-1) ?? NaN;
    const places = newest(/signup_cap constant integer := (\d+);/);
    const daysHeld = newest(/signup_expiry constant interval := interval '(\d+) days';/);
    for (const daily of [SIGNUPS_PER_SOURCE, SIGNUPS_PER_BROAD_SOURCE, SIGNUPS_PER_DOMAIN]) {
      expect(daily * (daysHeld + 1)).toBeLessThan(places);
    }
  });

  it('counts under the domain somebody can own', () => {
    expect(countedDomain('a@x.y.paper.co.uk')).toBe('paper.co.uk');
    expect(countedDomain('a@news.paper.org.uk')).toBe('paper.org.uk');
    expect(countedDomain('a@x.paper.com')).toBe('paper.com');
    expect(countedDomain('a@Paper.London')).toBe('paper.london');
    expect(countedDomain('a@x.paper.uk')).toBe('paper.uk');
    expect(countedDomain('a@GMAIL.com')).toBeUndefined();
  });

  it('counts a whole IPv6 /48 too, so a new /64 each time does not get by', () => {
    const limits = build();
    const ask = (n: number) =>
      'giveBack' in limits.signup(from(inOne48(n)), `e@p${String(n)}.example`, 0);
    const allowed = range(SIGNUPS_PER_BROAD_SOURCE + 5).map(ask);
    expect(allowed.filter((answer) => answer)).toHaveLength(SIGNUPS_PER_BROAD_SOURCE);
  });

  it('gives a sign-up that took no place back, and keeps one that did', async () => {
    const run = async (outcome: 'created' | 'repeat' | Error) => {
      let given = 0;
      const work = handleSignup(
        {
          method: 'POST',
          verifiedSubject: 'subject',
          verifiedAddress: 'editor@paper.example',
          fields: { name: 'nice-name', publicationName: 'NAME' },
        },
        {
          ports: {
            signUp: () =>
              typeof outcome === 'string' ? Promise.resolve(outcome) : Promise.reject(outcome),
          },
          limit: () => ({ giveBack: () => void (given += 1) }),
          alphaOwnerSubject: 'subject', // the configured owner, so the limit is what is tested
        }
      );
      await work.catch(() => undefined);
      return given;
    };
    expect(await run('created')).toBe(0);
    for (const none of [
      'repeat' as const,
      new TenantNameTakenError(),
      new SignupCapacityError(),
      new Error('database down'),
    ]) {
      expect(await run(none)).toBe(1);
    }
  });

  it('lets somebody try names until one is free', () => {
    const limits = build();
    for (const _ of range(SIGNUPS_PER_SOURCE * 3)) {
      const counted = limits.signup(from('198.51.100.1'), 'editor@paper.example', 0);
      expect('giveBack' in counted).toBe(true);
      if ('giveBack' in counted) counted.giveBack();
    }
  });

  it('records nothing when it is one too many', async () => {
    const answer = await handleSignup(
      {
        method: 'POST',
        verifiedSubject: 'subject',
        verifiedAddress: 'editor@paper.example',
        fields: { name: 'nice-name', publicationName: 'NAME' },
      },
      {
        ports: { signUp: () => Promise.reject(new Error('asked')) },
        limit: () => ({ retryAfterSeconds: 60 }),
        alphaOwnerSubject: 'subject', // the configured owner, so the limit is what is tested
      }
    );
    expect(answer).toEqual({ status: 429, body: '', retryAfterSeconds: 60 });
  });
});

describe('sabotage: each limit taken out', () => {
  const mutate = (name: string, cut: string, put: string) =>
    importSabotaged<typeof limit>(name, cut, put, SOURCE);

  it('without the count for each address, one address is sent links all day', async () => {
    const mutant = await mutate(
      'limit-no-address',
      'accountAddresses.attempt(inbox, nowMs).allowed',
      'true'
    );
    const answers = askFor(build(mutant.createRequestLimits), 'r@example.test', 10);
    expect(answers).not.toContain('skip');
  });

  it('without the count for each place, one place asks all day', async () => {
    const mutant = await mutate('limit-no-place', '? [[narrow, key]]', '? []');
    const limits = build(mutant.createRequestLimits);
    for (let n = 0; n <= ACCOUNTS_PER_SOURCE; n += 1) {
      const asked = limits.account(from('198.51.100.1'), `r${String(n)}@example.test`, 0);
      const signedUp = limits.signup(from('198.51.100.1'), `e@p${String(n)}.example`, 0);
      expect([plain(asked), 'giveBack' in signedUp]).toEqual(['store', true]);
    }
  });

  it('without the count for each /48, a new /64 each time gets by', async () => {
    const mutant = await mutate('limit-no-broad', '[broad, wide],', '');
    const limits = build(mutant.createRequestLimits);
    for (let n = 0; n <= ACCOUNTS_PER_BROAD_SOURCE; n += 1) {
      const asked = limits.account(from(inOne48(n)), `r${String(n)}@example.test`, 0);
      const signedUp = limits.signup(from(inOne48(n)), `e@p${String(n)}.example`, 0);
      expect([plain(asked), 'giveBack' in signedUp]).toEqual(['store', true]);
    }
  });

  it('without the count for each domain, one domain fills the places', async () => {
    const mutant = await mutate(
      'limit-no-domain',
      'counts.push([signupDomains',
      'void ([signupDomains'
    );
    const limits = build(mutant.createRequestLimits);
    const answers = Array.from(
      { length: SIGNUPS_PER_DOMAIN + 1 },
      (_, n) => 'giveBack' in limits.signup(from(place(n)), 'e@paper.example', 0)
    );
    expect(answers).not.toContain(false);
  });

  it('without the check, the account route stores a request past the limit', async () => {
    const mutant = await importSabotaged<typeof account>(
      'limit-route-ignores',
      "verdict !== 'skip' && deps",
      'deps',
      'frontdoor/accountRoute.ts'
    );
    const asked: unknown[] = [];
    await mutant.handleAccount(
      {
        method: 'POST',
        fields: { address: 'r@example.test', given_name: 'GIVEN', family_name: 'FAMILY' },
      },
      {
        ports: { requestAccount: (row) => Promise.resolve(void asked.push(row)) },
        accepts: () => true,
        limit: () => 'skip',
        wait: () => Promise.resolve(),
      }
    );
    expect(asked[0]).toBeDefined();
  });

  it('without the give-back, a request that was not stored uses up a try', async () => {
    const mutant = await importSabotaged<typeof account>(
      'limit-account-no-give-back',
      "if (verdict !== 'skip') verdict.giveBack();",
      '',
      'frontdoor/accountRoute.ts'
    );
    let given = 0;
    const asked = mutant.handleAccount(
      {
        method: 'POST',
        fields: { address: 'r@example.test', given_name: 'GIVEN', family_name: 'FAMILY' },
      },
      {
        ports: { requestAccount: () => Promise.reject(new Error('database down')) },
        accepts: () => true,
        limit: () => ({ giveBack: () => void (given += 1) }),
        wait: () => Promise.resolve(),
      }
    );
    await expect(asked).rejects.toThrow('database down');
    expect(given).toBe(0);
  });

  it('without the give-back, a taken name uses up the allowance', async () => {
    const mutant = await importSabotaged<typeof signup>(
      'limit-no-give-back',
      'if (!created) counted.giveBack();',
      '',
      'frontdoor/signupRoute.ts'
    );
    let given = 0;
    await mutant.handleSignup(
      {
        method: 'POST',
        verifiedSubject: 'subject',
        verifiedAddress: 'editor@paper.example',
        fields: { name: 'nice-name', publicationName: 'NAME' },
      },
      {
        ports: { signUp: () => Promise.reject(new TenantNameTakenError()) },
        limit: () => ({ giveBack: () => void (given += 1) }),
        alphaOwnerSubject: 'subject', // the configured owner, so the limit is what is tested
      }
    );
    expect(given).toBe(0);
  });
});
