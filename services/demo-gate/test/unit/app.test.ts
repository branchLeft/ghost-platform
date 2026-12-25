import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  hashIdOf,
  validateLeaseId,
  validateSlotName,
  type HashId,
  type LeaseId,
  type SlotName,
} from '@branchleft/ghost-platform-render-core';
import { FONT_PATH } from '../../src/style.js';
import {
  createGateHandler,
  PAGE_HEADERS,
  selectVerificationHash,
  VERIFY_PATH,
  type GateDeps,
} from '../../src/app.js';
import { hashPassphrase, parseArgon2idHash, type Argon2idHash } from '../../src/argon2id.js';
import { COOKIE_NAME, signCookie } from '../../src/cookie.js';
import {
  createDerivationGate,
  DerivationGateFullError,
  type DerivationGate,
} from '../../src/derivationGate.js';
import {
  createLeaseReader,
  createSlotsSource,
  type CurrentLease,
  type GatedHost,
} from '../../src/slots.js';
import {
  createAttemptCeiling,
  createSourceResolver,
  parseTrustedProxies,
} from 'ghost-platform-request-guard/dist/index.js';

const FAST = { memoryKiB: 8192, passes: 1, parallelism: 1 };
const KEY = Buffer.alloc(32, 3);
const HOST = 'a1b2.demo.example';
const OTHER_HOST = 'c3d4.demo.example';
const SLOT = validateSlotName('0');
const OTHER_SLOT = validateSlotName('1');
const LEASE_1 = validateLeaseId('01J9F4Q7ZC3M8V2K6X0R5T1B9D');
const LEASE_2 = validateLeaseId('01J9F4Q7ZC3M8V2K6X0R5T1B9E');
const PASSPHRASE = 'correct horse battery';
const NOW_MS = 1_900_000_000_000;

let slotHashPhc: string;
let slotHash: Argon2idHash;
let slotHashId: HashId;
let decoyHash: Argon2idHash;

beforeAll(async () => {
  slotHashPhc = await hashPassphrase(PASSPHRASE, FAST);
  slotHash = parseArgon2idHash(slotHashPhc);
  slotHashId = hashIdOf(slotHashPhc);
  decoyHash = parseArgon2idHash(await hashPassphrase('decoy', FAST));
});

interface Harness {
  deps: GateDeps;
  leases: Map<SlotName, CurrentLease>;
  logs: string[];
  now: { ms: number };
  base: string;
}

let server: Server;
let h: Harness;

async function start(over: Partial<GateDeps> = {}): Promise<Harness> {
  const leases = new Map<SlotName, CurrentLease>([
    [SLOT, { lease: LEASE_1, hashId: slotHashId }],
    [OTHER_SLOT, { lease: LEASE_1, hashId: slotHashId }],
  ]);
  const logs: string[] = [];
  const now = { ms: NOW_MS };
  const slots = new Map<string, GatedHost>([
    [HOST, { host: HOST, slot: SLOT, hash: slotHash, hashId: slotHashId }],
    [OTHER_HOST, { host: OTHER_HOST, slot: OTHER_SLOT, hash: slotHash, hashId: slotHashId }],
  ]);
  const deps: GateDeps = {
    slots: async () => slots,
    leaseOf: async (slot) => {
      const current = leases.get(slot);
      if (!current) throw new Error('no lease');
      return current;
    },
    signingKey: KEY,
    ceiling: createAttemptCeiling({ limit: 3, windowMs: 60_000, maxSources: 100 }),
    broadCeiling: createAttemptCeiling({ limit: 100, windowMs: 60_000, maxSources: 100 }),
    malformedCeiling: createAttemptCeiling({ limit: 100, windowMs: 60_000, maxSources: 100 }),
    derivationGate: createDerivationGate(4, 64),
    sources: createSourceResolver(parseTrustedProxies('127.0.0.1')),
    cookieTtlSeconds: 3600,
    decoyHash,
    nowMs: () => now.ms,
    log: (line) => logs.push(line),
    ...over,
  };
  const handler = createGateHandler(deps);
  server = createServer((req, res) => void handler(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { deps, leases, logs, now, base: `http://127.0.0.1:${port}` };
}

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function send(
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: string
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(`${h.base}${path}`, { method, headers }, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () =>
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: data })
      );
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const verifyAs = (host: string, cookie?: string, extra: Record<string, string> = {}) =>
  send('GET', VERIFY_PATH, { host, ...(cookie ? { cookie } : {}), ...extra });

const login = (
  passphrase: string,
  opts: { host?: string; source?: string; r?: string; contentType?: string } = {}
) =>
  send(
    'POST',
    '/__gate/login',
    {
      host: opts.host ?? HOST,
      'content-type': opts.contentType ?? 'application/x-www-form-urlencoded',
      'x-forwarded-for': opts.source ?? '203.0.113.1',
    },
    new URLSearchParams({ passphrase, ...(opts.r === undefined ? {} : { r: opts.r }) }).toString()
  );

const cookieFor = (slot: SlotName, lease: LeaseId, exp = NOW_MS / 1000 + 3600) =>
  `${COOKIE_NAME}=${signCookie(KEY, { slot, lease, exp })}`;

function cookieFrom(reply: Reply): string {
  const header = reply.headers['set-cookie'];
  const value = (Array.isArray(header) ? header[0] : header) ?? '';
  return value.split(';')[0] ?? '';
}

beforeEach(async () => {
  h = await start();
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/**
 * `selectVerificationHash` is what `login()` actually derives against; a
 * test on the HTTP status alone cannot tell "derived against the decoy
 * and it didn't match" apart from "never derived against anything" --
 * both end in 401. This proves the decision itself, independent of
 * whether a derivation gate skips it (covered separately below).
 */
describe('selectVerificationHash', () => {
  // A function, not a constant: the fixtures it closes over are only set
  // by `beforeAll` once tests start running, after this describe block's
  // own body has already executed once to register them.
  const anyGated = (): GatedHost => ({
    host: HOST,
    slot: SLOT,
    hash: slotHash,
    hashId: slotHashId,
  });

  it('is the slot hash only when tied to a known gated host', () => {
    expect(selectVerificationHash(anyGated(), true, decoyHash)).toBe(slotHash);
  });

  it('is the decoy when untied, even though the host is known -- the mid-recycle case', () => {
    expect(selectVerificationHash(anyGated(), false, decoyHash)).toBe(decoyHash);
  });

  it('is the decoy when there is no gated host at all -- the unknown-host case', () => {
    expect(selectVerificationHash(undefined, false, decoyHash)).toBe(decoyHash);
    // `tied` cannot legitimately be true with no host, but the function
    // must still refuse to hand back a hash that doesn't exist.
    expect(selectVerificationHash(undefined, true, decoyHash)).toBe(decoyHash);
  });
});

describe('verify (the forward_auth target)', () => {
  it('refuses a request with no cookie, showing the passphrase form for the original path', async () => {
    const reply = await verifyAs(HOST, undefined, { 'x-forwarded-uri': '/ghost/#/dashboard' });
    expect(reply.status).toBe(401);
    expect(reply.body).toContain('name="passphrase"');
    expect(reply.body).toContain('value="/ghost/#/dashboard"');
    expect(reply.headers['x-robots-tag']).toBe('noindex, nofollow');
    expect(reply.headers['cache-control']).toBe('no-store');
  });

  it("admits a valid cookie for the current lease of this host's slot", async () => {
    expect((await verifyAs(HOST, cookieFor(SLOT, LEASE_1))).status).toBe(200);
  });

  it('increments the traffic counter for the admitted slot, and only on a 200', async () => {
    const counts: SlotName[] = [];
    h = await start({
      trafficCounter: {
        async increment(slot) {
          counts.push(slot);
        },
      },
    });
    // A refused request first -- must never increment.
    expect((await verifyAs(HOST, undefined)).status).toBe(401);
    expect(counts).toEqual([]);
    expect((await verifyAs(HOST, cookieFor(SLOT, LEASE_1))).status).toBe(200);
    expect(counts).toEqual([SLOT]);
  });

  it('never throws when no traffic counter is configured -- the default, unwired case', async () => {
    // `start()` in `beforeEach` already omits `trafficCounter`; this is
    // the sabotage's own control case, asserted directly rather than
    // inferred from the admit test above passing for an unrelated reason.
    expect(h.deps.trafficCounter).toBeUndefined();
    expect((await verifyAs(HOST, cookieFor(SLOT, LEASE_1))).status).toBe(200);
  });

  it('answers HEAD the same way as GET', async () => {
    const reply = await send('HEAD', VERIFY_PATH, { host: HOST, cookie: cookieFor(SLOT, LEASE_1) });
    expect(reply.status).toBe(200);
  });

  it('refuses a cookie issued against a lease the slot no longer holds', async () => {
    const cookie = cookieFor(SLOT, LEASE_1);
    h.leases.set(SLOT, { lease: LEASE_2, hashId: slotHashId });
    expect((await verifyAs(HOST, cookie)).status).toBe(401);
  });

  it('refuses every cookie when the slot has no current lease', async () => {
    h.leases.delete(SLOT);
    expect((await verifyAs(HOST, cookieFor(SLOT, LEASE_1))).status).toBe(401);
  });

  it('refuses a valid cookie for another slot on this host', async () => {
    expect((await verifyAs(HOST, cookieFor(OTHER_SLOT, LEASE_1))).status).toBe(401);
  });

  it('refuses an expired cookie', async () => {
    expect((await verifyAs(HOST, cookieFor(SLOT, LEASE_1, NOW_MS / 1000 - 1))).status).toBe(401);
  });

  it('refuses a tampered cookie', async () => {
    const cookie = cookieFor(SLOT, LEASE_1);
    const tampered = cookie.replace(LEASE_1, LEASE_2);
    expect((await verifyAs(HOST, tampered)).status).toBe(401);
  });

  it('admits when one of several gate cookies is valid', async () => {
    const reply = await verifyAs(HOST, `${cookieFor(SLOT, LEASE_2)}; ${cookieFor(SLOT, LEASE_1)}`);
    expect(reply.status).toBe(200);
  });

  it('answers 404 for an unknown host, and never 2xx for a request with no host at all', async () => {
    expect((await verifyAs('unknown.demo.example', cookieFor(SLOT, LEASE_1))).status).toBe(404);
    const noHost = await new Promise<number>((resolve, reject) => {
      const req = request(`${h.base}${VERIFY_PATH}`, { setHost: false }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end();
    });
    // Node's own parser answers a request with no Host header 400 before the gate sees it.
    expect([400, 404]).toContain(noHost);
  });

  it('ignores the port on the host header', async () => {
    expect((await verifyAs(`${HOST}:443`, cookieFor(SLOT, LEASE_1))).status).toBe(200);
  });

  it('never reflects an off-site return path into the form', async () => {
    const reply = await verifyAs(HOST, undefined, { 'x-forwarded-uri': '//evil.example/' });
    expect(reply.body).toContain('value="/"');
  });
});

describe('login', () => {
  it('issues a lease-bound cookie and redirects to the return path on the right passphrase', async () => {
    const reply = await login(PASSPHRASE, { r: '/ghost/' });
    expect(reply.status).toBe(303);
    expect(reply.headers.location).toBe('/ghost/');
    const setCookie = String(reply.headers['set-cookie']);
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/Secure/);
    expect(setCookie).toMatch(/SameSite=Lax/);
    expect(setCookie).toMatch(/Path=\//);
    expect(setCookie).toMatch(/Max-Age=3600/);
    expect(setCookie).not.toMatch(/Domain=/i);
    expect(setCookie).toContain(`.${LEASE_1}.`);
    expect((await verifyAs(HOST, cookieFrom(reply))).status).toBe(200);
  });

  it('derives exactly once per attempt, whether tied, untied, mid-recycle or unknown -- never skipped', async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const inner = createDerivationGate(4, 64);
    let calls = 0;
    const countingGate: DerivationGate = {
      run: (fn) => {
        calls += 1;
        return inner.run(fn);
      },
    };
    h = await start({
      derivationGate: countingGate,
      ceiling: createAttemptCeiling({ limit: 10, windowMs: 60_000, maxSources: 100 }),
    });

    await login(PASSPHRASE); // tied, matches
    expect(calls).toBe(1);
    await login('wrong'); // tied, does not match
    expect(calls).toBe(2);
    await login(PASSPHRASE, { host: 'unknown.demo.example' }); // no gated host at all
    expect(calls).toBe(3);
    h.leases.set(SLOT, { lease: LEASE_1, hashId: 'deadbeefdeadbeef' as HashId }); // untied: mid-recycle
    await login(PASSPHRASE);
    expect(calls).toBe(4);
    h.leases.delete(SLOT); // no lease record at all
    await login(PASSPHRASE);
    expect(calls).toBe(5);
  });

  it('issues a cookie that dies when the slot is recycled', async () => {
    const cookie = cookieFrom(await login(PASSPHRASE));
    h.leases.set(SLOT, { lease: LEASE_2, hashId: slotHashId });
    expect((await verifyAs(HOST, cookie)).status).toBe(401);
  });

  it('issues a cookie that expires with its TTL', async () => {
    const cookie = cookieFrom(await login(PASSPHRASE));
    h.now.ms += 3600 * 1000;
    expect((await verifyAs(HOST, cookie)).status).toBe(401);
  });

  it('issues a cookie that does not open another slot', async () => {
    const cookie = cookieFrom(await login(PASSPHRASE));
    expect((await verifyAs(OTHER_HOST, cookie)).status).toBe(401);
  });

  it('refuses a wrong passphrase with the form and no cookie', async () => {
    const reply = await login('wrong');
    expect(reply.status).toBe(401);
    expect(reply.headers['set-cookie']).toBeUndefined();
    expect(reply.body).toContain('That passphrase did not open this site. Check it and try again.');
    expect(reply.headers['content-security-policy']).toBe(PAGE_HEADERS['Content-Security-Policy']);
  });

  it('refuses the right passphrase on a slot with no current lease', async () => {
    h.leases.delete(SLOT);
    const reply = await login(PASSPHRASE);
    expect(reply.status).toBe(401);
    expect(reply.headers['set-cookie']).toBeUndefined();
  });

  it('refuses the right passphrase on an unknown host', async () => {
    const reply = await login(PASSPHRASE, { host: 'unknown.demo.example' });
    expect(reply.status).toBe(401);
    expect(reply.headers['set-cookie']).toBeUndefined();
  });

  it('refuses with 503 and no cookie when the derivation gate is full, without denying the passphrase', async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    h = await start({
      derivationGate: {
        run: () => {
          throw new DerivationGateFullError();
        },
      },
    });
    const reply = await login(PASSPHRASE);
    expect(reply.status).toBe(503);
    expect(reply.headers['retry-after']).toBe('1');
    expect(reply.headers['set-cookie']).toBeUndefined();
    expect(reply.body).not.toContain('That passphrase did not open this site.');
  });

  it('propagates an unexpected derivation-gate error as a 500, not a 503', async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    h = await start({
      derivationGate: {
        run: () => {
          throw new Error('gate wiring broke');
        },
      },
    });
    const reply = await login(PASSPHRASE);
    expect(reply.status).toBe(500);
    expect(h.logs.join()).toContain('gate wiring broke');
  });

  it('refunds the ceiling attempt on a 503, so it never counts against the visitor', async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    let calls = 0;
    h = await start({
      derivationGate: {
        run: () => {
          calls += 1;
          throw new DerivationGateFullError();
        },
      },
      ceiling: createAttemptCeiling({ limit: 1, windowMs: 60_000, maxSources: 100 }),
    });
    expect((await login(PASSPHRASE)).status).toBe(503);
    // Had the first attempt not been refunded, a ceiling of 1 would refuse
    // this second one with 429 before the derivation gate is ever asked --
    // `calls` would stay at 1.
    expect((await login(PASSPHRASE)).status).toBe(503);
    expect(calls).toBe(2);
  });

  it('refuses past the ceiling from one source while another source still gets through', async () => {
    for (let i = 0; i < 3; i++) expect((await login('wrong')).status).toBe(401);
    const refused = await login(PASSPHRASE);
    expect(refused.status).toBe(429);
    expect(refused.headers['retry-after']).toBe('60');
    expect(refused.headers['set-cookie']).toBeUndefined();
    expect((await login(PASSPHRASE, { source: '203.0.113.2' })).status).toBe(303);
  });

  it('cannot be reset by a client adding its own X-Forwarded-For entries to the left', async () => {
    for (let i = 0; i < 3; i++) await login('wrong');
    const reply = await login(PASSPHRASE, { source: '198.51.100.7, 203.0.113.1' });
    expect(reply.status).toBe(429);
  });

  it('keys on the socket peer when the peer is not a trusted proxy', async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    h = await start({ sources: createSourceResolver(parseTrustedProxies('')) });
    for (let i = 0; i < 3; i++) await login('wrong', { source: `198.51.100.${i}` });
    expect((await login(PASSPHRASE, { source: '198.51.100.99' })).status).toBe(429);
  });

  it('refuses once the broad ceiling trips, even though each /64 is still under its own narrow limit', async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    h = await start({
      broadCeiling: createAttemptCeiling({ limit: 2, windowMs: 60_000, maxSources: 100 }),
    });
    // Three distinct /64s inside one /48: none trips its own narrow limit
    // of 3, but all three share one broad bucket capped at 2.
    const addr = (suffix: string) => `2001:db8:aaaa:${suffix}::1`;
    expect((await login('wrong', { source: addr('0') })).status).toBe(401);
    expect((await login('wrong', { source: addr('1') })).status).toBe(401);
    const third = await login(PASSPHRASE, { source: addr('2') });
    expect(third.status).toBe(429);
  });

  it('does not let one /64 spend a /48 budget past its own narrow limit, locking out a neighbour', async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    h = await start({
      ceiling: createAttemptCeiling({ limit: 3, windowMs: 60_000, maxSources: 100 }),
      broadCeiling: createAttemptCeiling({ limit: 5, windowMs: 60_000, maxSources: 100 }),
    });
    const attacker = '2001:db8:cccc:0::1';
    // Far past the attacker's own narrow limit of 3. Charging the broad
    // bucket on every one of these -- rather than only on the 3 the
    // narrow ceiling actually admits -- would spend the whole broad
    // budget (5) on one source's refused attempts alone.
    for (let i = 0; i < 20; i++) await login('wrong', { source: attacker });
    const neighbour = '2001:db8:cccc:9999::1'; // same /48, a different /64
    expect((await login(PASSPHRASE, { source: neighbour })).status).toBe(303);
  });

  it('bounds how many narrow-table entries one /48 can create, so it cannot fill the table alone', async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    h = await start({
      ceiling: createAttemptCeiling({ limit: 10, windowMs: 60_000, maxSources: 5 }),
      broadCeiling: createAttemptCeiling({ limit: 3, windowMs: 60_000, maxSources: 100 }),
    });
    // Five distinct /64s inside one /48, one attempt each: more than the
    // broad budget (3), but fewer than the narrow table's own capacity
    // (5) -- so if the flood filled the table, it would be the /48
    // budget doing it, not running out of table.
    const addr = (suffix: string) => `2001:db8:dddd:${suffix}::1`;
    for (const suffix of ['0', '1', '2', '3', '4']) {
      await login('wrong', { source: addr(suffix) });
    }
    // An unrelated visitor, outside that /48, must still get an ordinary
    // refusal -- not a full-table 429 -- which only holds if the flood
    // above created at most 3 narrow entries (the broad budget), not 5.
    const unrelated = await login('wrong', { source: '203.0.113.99' });
    expect(unrelated.status).toBe(401);
  });

  it('reclaims a ceiling table once its windows expire, rather than refusing everyone forever', async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    h = await start({
      broadCeiling: createAttemptCeiling({ limit: 10, windowMs: 60_000, maxSources: 5 }),
    });
    // Five distinct IPv4 visitors fill the broad table to its capacity of 5.
    for (let i = 0; i < 5; i++) {
      expect((await login(PASSPHRASE, { source: `203.0.113.${i}` })).status).toBe(303);
    }
    // Two windows later: a new visitor, a returning one, and -- a month
    // further on still -- another new one must all be admitted. A table
    // that once reached capacity must not refuse every source forever;
    // only `login()`'s own peek-before-charge pattern can ever run a
    // sweep here, since nothing calls `attempt` once `peek` has refused.
    h.now.ms += 2 * 60_000;
    expect((await login(PASSPHRASE, { source: '198.51.100.200' })).status).toBe(303);
    expect((await login(PASSPHRASE, { source: '203.0.113.0' })).status).toBe(303);
    h.now.ms += 30 * 24 * 3600 * 1000;
    expect((await login(PASSPHRASE, { source: '198.51.100.201' })).status).toBe(303);
  });

  it('refuses a trusted peer that did not say who the client is', async () => {
    const reply = await send(
      'POST',
      '/__gate/login',
      { host: HOST, 'content-type': 'application/x-www-form-urlencoded' },
      `passphrase=${encodeURIComponent(PASSPHRASE)}`
    );
    expect(reply.status).toBe(403);
    expect(h.logs.join()).toContain('source could not be established');
  });

  it.each([
    ['a JSON body', { contentType: 'application/json' }],
    ['an empty passphrase', {}],
  ])('rejects %s', async (_label, opts) => {
    const passphrase = _label === 'an empty passphrase' ? '' : PASSPHRASE;
    expect((await login(passphrase, opts)).status).toBe(400);
  });

  it('rejects an over-long passphrase without deriving it', async () => {
    expect((await login('x'.repeat(257))).status).toBe(400);
  });

  it('rejects an oversized body', async () => {
    const reply = await send(
      'POST',
      '/__gate/login',
      {
        host: HOST,
        'content-type': 'application/x-www-form-urlencoded',
        'x-forwarded-for': '203.0.113.1',
      },
      `passphrase=${'x'.repeat(4096)}`
    );
    expect(reply.status).toBe(400);
  });

  it('falls back to the root for an off-site return path', async () => {
    expect((await login(PASSPHRASE, { r: 'https://evil.example/' })).headers.location).toBe('/');
    expect(
      (await login(PASSPHRASE, { r: '/\\evil.example', source: '203.0.113.5' })).headers.location
    ).toBe('/');
  });

  it.each([
    ['a reader’s log-in link', '/members/?token=abc&action=signin'],
    [
      'a link with an address and special characters in it',
      '/members/?token=a%2Bb_c-d&action=signup&r=https%3A%2F%2Fsite.example%2F%3Fx%3D1%26y%3D%27%22%3C%C3%A9',
    ],
    ['an invitation to write, its token in the path', '/ghost/signup/YWJjfDEyMw==/'],
  ])('keeps %s whole, from the passphrase form to the redirect', async (_name, path) => {
    const form = await verifyAs(HOST, undefined, { 'x-forwarded-uri': path });
    expect(form.status).toBe(401);
    expect(form.body).toContain(`name="r" value="${path.replace(/&/g, '&amp;')}"`);
    const reply = await login(PASSPHRASE, { r: path });
    expect(reply.status).toBe(303);
    expect(reply.headers.location).toBe(path);
  });

  it.each([
    { label: 'narrow', limits: { narrow: 10, broad: 100 } },
    { label: 'broad', limits: { narrow: 100, broad: 10 } },
  ])('ten malformed POSTs do not lock a valid login', async ({ limits }) => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const inner = createDerivationGate(4, 64);
    let calls = 0;
    const countingGate: DerivationGate = {
      run: (fn) => {
        calls += 1;
        return inner.run(fn);
      },
    };
    h = await start({
      derivationGate: countingGate,
      ceiling: createAttemptCeiling({ limit: limits.narrow, windowMs: 60_000, maxSources: 100 }),
      broadCeiling: createAttemptCeiling({
        limit: limits.broad,
        windowMs: 60_000,
        maxSources: 100,
      }),
    });
    const source = '203.0.113.1';
    const malformedKinds: Array<() => Promise<Reply>> = [
      () => login(PASSPHRASE, { source, contentType: 'application/json' }),
      () =>
        send(
          'POST',
          '/__gate/login',
          { host: HOST, 'x-forwarded-for': source },
          `passphrase=${PASSPHRASE}`
        ),
      () => login('', { source }),
      () => login('x'.repeat(257), { source }),
      () =>
        send(
          'POST',
          '/__gate/login',
          {
            host: HOST,
            'content-type': 'application/x-www-form-urlencoded',
            'x-forwarded-for': source,
          },
          `passphrase=${'x'.repeat(4096)}`
        ),
    ];
    // Two passes over the five kinds: ten malformed requests from one source.
    for (const sendMalformed of [...malformedKinds, ...malformedKinds]) {
      expect((await sendMalformed()).status).toBe(400);
    }
    const valid = await login(PASSPHRASE, { source });
    expect(valid.status).toBe(303);
    expect(valid.headers['set-cookie']).toBeDefined();
    expect(calls).toBe(1);
  });

  it('a malformed flood is bounded and never locks a valid login', async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const inner = createDerivationGate(4, 64);
    let calls = 0;
    const countingGate: DerivationGate = {
      run: (fn) => {
        calls += 1;
        return inner.run(fn);
      },
    };
    h = await start({
      derivationGate: countingGate,
      ceiling: createAttemptCeiling({ limit: 10, windowMs: 60_000, maxSources: 100 }),
      broadCeiling: createAttemptCeiling({ limit: 10, windowMs: 60_000, maxSources: 100 }),
      malformedCeiling: createAttemptCeiling({ limit: 5, windowMs: 60_000, maxSources: 100 }),
    });
    const source = '203.0.113.1';
    const malformedKinds: Array<() => Promise<Reply>> = [
      () => login(PASSPHRASE, { source, contentType: 'application/json' }),
      () => login('', { source }),
      () => login('x'.repeat(257), { source }),
      () =>
        send(
          'POST',
          '/__gate/login',
          {
            host: HOST,
            'content-type': 'application/x-www-form-urlencoded',
            'x-forwarded-for': source,
          },
          `passphrase=${'x'.repeat(4096)}`
        ),
    ];
    // Twenty malformed POSTs from one source: five passes over the four
    // kinds. The first five are answered 400, the rest refused with 429.
    const flood = [0, 1, 2, 3, 4].flatMap(() => malformedKinds);
    for (const [index, sendMalformed] of flood.entries()) {
      const reply = await sendMalformed();
      if (index < 5) {
        expect(reply.status).toBe(400);
      } else {
        expect(reply.status).toBe(429);
        expect(reply.headers['retry-after']).toBeDefined();
      }
    }
    // The same source's valid login is admitted, and derives exactly once.
    const valid = await login(PASSPHRASE, { source });
    expect(valid.status).toBe(303);
    expect(valid.headers['set-cookie']).toBeDefined();
    expect(calls).toBe(1);
    // The valid login is itself one charge on the main ceiling (limit 10),
    // so nine wrong passphrases are admitted and the tenth is refused.
    for (let i = 0; i < 9; i++) {
      expect((await login('wrong', { source })).status).toBe(401);
    }
    expect((await login('wrong', { source })).status).toBe(429);
  });

  it('a valid login, and a wrong passphrase, never charge the malformed ceiling', async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const inner = createAttemptCeiling({ limit: 100, windowMs: 60_000, maxSources: 100 });
    let charged = 0;
    h = await start({
      malformedCeiling: {
        ...inner,
        attempt: (source, nowMs) => {
          charged += 1;
          return inner.attempt(source, nowMs);
        },
      },
    });
    const source = '203.0.113.2';
    expect((await login(PASSPHRASE, { source })).status).toBe(303);
    expect((await login('wrong', { source })).status).toBe(401);
    expect(charged).toBe(0);
    // The control: a malformed request is the one thing that charges it.
    expect((await login('', { source })).status).toBe(400);
    expect(charged).toBe(1);
  });

  it('a valid login still succeeds from a source the full malformed table cannot admit', async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    h = await start({
      malformedCeiling: createAttemptCeiling({ limit: 5, windowMs: 60_000, maxSources: 2 }),
    });
    // Two other sources fill the malformed table to its limit.
    expect((await login('', { source: '203.0.113.3' })).status).toBe(400);
    expect((await login('', { source: '203.0.113.4' })).status).toBe(400);
    // A third source's malformed request is refused for want of a table entry.
    const third = '203.0.113.5';
    expect((await login('', { source: third })).status).toBe(429);
    // Its valid login is not a malformed request: it succeeds.
    const valid = await login(PASSPHRASE, { source: third });
    expect(valid.status).toBe(303);
    expect(valid.headers['set-cookie']).toBeDefined();
  });

  it('ten wrong passphrases still lock the eleventh', async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    h = await start({
      ceiling: createAttemptCeiling({ limit: 10, windowMs: 60_000, maxSources: 100 }),
      broadCeiling: createAttemptCeiling({ limit: 10, windowMs: 60_000, maxSources: 100 }),
    });
    for (let i = 0; i < 10; i++) expect((await login('wrong')).status).toBe(401);
    const locked = await login(PASSPHRASE);
    expect(locked.status).toBe(429);
    expect(locked.headers['retry-after']).toBe('60');
    expect(locked.headers['set-cookie']).toBeUndefined();
  });

  it('concurrent well-formed attempts cannot exceed the ceiling', async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const inner = createDerivationGate(4, 64);
    let calls = 0;
    const countingGate: DerivationGate = {
      run: (fn) => {
        calls += 1;
        return inner.run(fn);
      },
    };
    h = await start({
      derivationGate: countingGate,
      ceiling: createAttemptCeiling({ limit: 3, windowMs: 60_000, maxSources: 100 }),
      broadCeiling: createAttemptCeiling({ limit: 3, windowMs: 60_000, maxSources: 100 }),
    });
    const replies = await Promise.all(Array.from({ length: 10 }, () => login('wrong')));
    const statuses = replies.map((reply) => reply.status).sort((a, b) => a - b);
    expect(statuses).toEqual([401, 401, 401, 429, 429, 429, 429, 429, 429, 429]);
    expect(calls).toBe(3);
  });

  it.each([
    { label: 'unknown host', host: 'unknown.demo.example', prepare: (): void => undefined },
    {
      label: 'no lease',
      host: HOST,
      prepare: (): void => {
        h.leases.delete(SLOT);
      },
    },
    {
      label: 'untied lease',
      host: HOST,
      prepare: (): void => {
        h.leases.set(SLOT, { lease: LEASE_1, hashId: 'deadbeefdeadbeef' as HashId });
      },
    },
  ])(
    'unknown-host, no-lease and untied requests are charged before they derive',
    async ({ host, prepare }) => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      h = await start({
        ceiling: createAttemptCeiling({ limit: 1, windowMs: 60_000, maxSources: 100 }),
        broadCeiling: createAttemptCeiling({ limit: 1, windowMs: 60_000, maxSources: 100 }),
      });
      prepare();
      expect((await login(PASSPHRASE, { host })).status).toBe(401);
      expect((await login(PASSPHRASE, { host })).status).toBe(429);
    }
  );
});

/**
 * The recycle race regression test, against the real file-backed slots and
 * lease readers -- an in-memory double cannot reproduce it, since the race
 * lives entirely in how two independently written files interact.
 * See ../../README.md#the-recycle-contract.
 */
describe('the recycle race, against the real file-backed slots and lease readers', () => {
  const RACE_HOST = 'race.demo.example';
  const RACE_SLOT = validateSlotName('race');
  const OLD_PASSPHRASE = 'the-previous-visitors-passphrase';
  const NEW_PASSPHRASE = 'the-next-visitors-passphrase';
  const OLD_LEASE = validateLeaseId('01J9F4Q7ZC3M8V2K6X0R5T1B9F');
  const NEW_LEASE = validateLeaseId('01J9F4Q7ZC3M8V2K6X0R5T1BA0');

  let dir: string;
  let oldHashPhc: string;
  let newHashPhc: string;

  beforeAll(async () => {
    oldHashPhc = await hashPassphrase(OLD_PASSPHRASE, FAST);
    newHashPhc = await hashPassphrase(NEW_PASSPHRASE, FAST);
  });

  function writeSlots(hashPhc: string): void {
    writeFileSync(
      join(dir, 'slots.json'),
      JSON.stringify({
        slots: [
          { host: RACE_HOST, slot: RACE_SLOT, gate: { kind: 'passphrase', argon2idHash: hashPhc } },
        ],
      })
    );
  }

  // Beside its final name and renamed into place, as the broker's own
  // contract requires (render-core/src/lease.ts): a reader must never see
  // a half-written record.
  function writeLease(lease: string, hashPhc: string): void {
    const tmpPath = join(dir, `.${RACE_SLOT}.tmp`);
    writeFileSync(tmpPath, JSON.stringify({ slot: RACE_SLOT, lease, hashId: hashIdOf(hashPhc) }));
    renameSync(tmpPath, join(dir, `${RACE_SLOT}.json`));
  }

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'demo-gate-race-'));
    writeSlots(oldHashPhc);
    writeLease(OLD_LEASE, oldHashPhc);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    h = await start({
      slots: createSlotsSource(join(dir, 'slots.json')),
      leaseOf: createLeaseReader(dir),
    });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('a tied pair (both files agree) admits the passphrase that matches them, ordinary operation', async () => {
    const reply = await login(OLD_PASSPHRASE, { host: RACE_HOST });
    expect(reply.status).toBe(303);
  });

  it('Race A: the new lease record lands before the new hash -- the old passphrase must not mint a cookie on the new lease', async () => {
    // Mid-recycle: the lease record already names the new tenancy (a fresh
    // lease id, hashId tied to the hash the broker is about to write), but
    // slots.json still serves the old hash -- exactly the window the
    // vulnerable code trusted.
    writeLease(NEW_LEASE, newHashPhc);
    const reply = await login(OLD_PASSPHRASE, { host: RACE_HOST });
    expect(reply.status).toBe(401);
    expect(reply.headers['set-cookie']).toBeUndefined();
  });

  it('once both files catch up to the new tenancy, the new passphrase is admitted and bound to the new lease', async () => {
    writeSlots(newHashPhc);
    writeLease(NEW_LEASE, newHashPhc);
    const reply = await login(NEW_PASSPHRASE, { host: RACE_HOST });
    expect(reply.status).toBe(303);
    expect(String(reply.headers['set-cookie'])).toContain(`.${NEW_LEASE}.`);
  });

  it('a lease record whose hashId names neither the old nor the new hash refuses everyone', async () => {
    writeLease(NEW_LEASE, 'a-hash-string-belonging-to-no-write-that-happened');
    expect((await login(OLD_PASSPHRASE, { host: RACE_HOST })).status).toBe(401);
    expect((await login(NEW_PASSPHRASE, { host: RACE_HOST })).status).toBe(401);
  });
});

describe('everything else', () => {
  it.each([
    ['GET', '/'],
    ['GET', '/__gate/login'],
    ['POST', VERIFY_PATH],
    ['GET', '/__gate/verifyx'],
  ])('answers %s %s with 404', async (method, path) => {
    expect((await send(method, path, { host: HOST })).status).toBe(404);
  });

  it('fails closed with a 500 when the slots source throws', async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    h = await start({
      slots: async () => {
        throw new Error('slots file unreadable');
      },
    });
    const reply = await verifyAs(HOST, cookieFor(SLOT, LEASE_1));
    expect(reply.status).toBe(500);
    expect(h.logs.join()).toContain('slots file unreadable');
  });
});

describe('the font route', () => {
  it('answers the font to a visitor with no passphrase, with no cookie, in WOFF2 and cacheable', async () => {
    const reply = await send('GET', FONT_PATH, { host: HOST });
    expect(reply.status).toBe(200);
    expect(reply.headers['content-type']).toBe('font/woff2');
    expect(reply.headers['cache-control']).toBe('public, max-age=86400');
    expect(reply.headers['set-cookie']).toBeUndefined();
    expect(reply.body.slice(0, 4)).toBe('wOF2');
  });

  it('answers HEAD for the font the same way', async () => {
    const reply = await send('HEAD', FONT_PATH, { host: HOST });
    expect(reply.status).toBe(200);
    expect(reply.headers['content-type']).toBe('font/woff2');
  });

  it('answers no other font path to a visitor with no passphrase', async () => {
    for (const path of ['/__gate/other.woff2', '/__gate/jost.woff', '/__gate/jost.woff2/x']) {
      expect((await send('GET', path, { host: HOST })).status).not.toBe(200);
    }
  });

  it('does not answer a POST to the font path with the font', async () => {
    expect((await send('POST', FONT_PATH, { host: HOST })).status).not.toBe(200);
  });
});

describe('the slot a 200 names (X-Demo-Slot)', () => {
  it("carries the slot the host name maps to, on each trial's own host", async () => {
    const ours = await verifyAs(HOST, cookieFor(SLOT, LEASE_1));
    expect(ours.status).toBe(200);
    expect(ours.headers['x-demo-slot']).toBe('0');
    const theirs = await verifyAs(OTHER_HOST, cookieFor(OTHER_SLOT, LEASE_1));
    expect(theirs.status).toBe(200);
    expect(theirs.headers['x-demo-slot']).toBe('1');
  });

  it('carries it on HEAD too', async () => {
    const reply = await send('HEAD', VERIFY_PATH, { host: HOST, cookie: cookieFor(SLOT, LEASE_1) });
    expect(reply.headers['x-demo-slot']).toBe('0');
  });

  it('never takes the slot from the request', async () => {
    const reply = await verifyAs(HOST, cookieFor(SLOT, LEASE_1), { 'X-Demo-Slot': '1' });
    expect(reply.status).toBe(200);
    expect(reply.headers['x-demo-slot']).toBe('0');
  });

  it("a cookie made for one trial's slot gets no header on another trial's host", async () => {
    const onOtherHost = await verifyAs(OTHER_HOST, cookieFor(SLOT, LEASE_1));
    expect(onOtherHost.status).toBe(401);
    expect(onOtherHost.headers['x-demo-slot']).toBeUndefined();
    const onThisHost = await verifyAs(HOST, cookieFor(OTHER_SLOT, LEASE_1));
    expect(onThisHost.status).toBe(401);
    expect(onThisHost.headers['x-demo-slot']).toBeUndefined();
  });

  it('with cookies for two trials, names only the slot of the host it was asked on', async () => {
    const both = `${cookieFor(SLOT, LEASE_1)}; ${cookieFor(OTHER_SLOT, LEASE_1)}`;
    const reply = await verifyAs(OTHER_HOST, both);
    expect(reply.status).toBe(200);
    expect(reply.headers['x-demo-slot']).toBe('1');
  });

  it('no other answer carries it: refusals, the unknown host, and a login', async () => {
    const refusals = [
      await verifyAs(HOST, undefined),
      await verifyAs('unknown.demo.example', cookieFor(SLOT, LEASE_1)),
      await login('wrong'),
      await login(PASSPHRASE),
    ];
    expect(refusals.map((r) => r.status)).toEqual([401, 404, 401, 303]);
    for (const reply of refusals) expect(reply.headers['x-demo-slot']).toBeUndefined();
  });

  it('a slots file that does not exist answers 404 for every host', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'demo-gate-app-'));
    try {
      h = await start({ slots: createSlotsSource(join(dir, 'missing.json')) });
      expect((await verifyAs(HOST, cookieFor(SLOT, LEASE_1))).status).toBe(404);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a bad entry refuses only its own host; the good entry is still admitted with its slot', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'demo-gate-app-'));
    try {
      const path = join(dir, 'slots.json');
      writeFileSync(
        path,
        JSON.stringify({
          slots: [
            { host: HOST, slot: '0', gate: { kind: 'passphrase', argon2idHash: slotHashPhc } },
            {
              host: 'bad.demo.example',
              slot: '1',
              gate: { kind: 'none' },
            },
          ],
        })
      );
      const skips: string[] = [];
      h = await start({ slots: createSlotsSource(path, (line) => skips.push(line)) });
      const good = await verifyAs(HOST, cookieFor(SLOT, LEASE_1));
      expect(good.status).toBe(200);
      expect(good.headers['x-demo-slot']).toBe('0');
      expect((await verifyAs('bad.demo.example', cookieFor(OTHER_SLOT, LEASE_1))).status).toBe(404);
      expect(skips).toEqual(['slots entry 1 skipped: bad gate']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
