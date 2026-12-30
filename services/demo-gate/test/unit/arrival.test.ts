import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { VERIFY_PATH } from '../../src/app.js';
import { COOKIE_NAME, TIE_COOKIE_NAME, tieHashOf } from '../../src/cookie.js';
import { createFileLedger } from '../../src/usedTokens.js';
import { generateKeyPair, mintInvitation } from '../helpers/invitations.js';
import {
  cookieOf,
  HOST,
  jtiOf,
  MAX_INVALID_ATTEMPTS,
  keys,
  NOW_S,
  OTHER_HOST,
  otherKeys,
  PORTAL_SIGN_IN_URL,
  SLOT,
  startArrivalHarness,
  TIE_COOKIE,
  type ArrivalHarness,
} from '../helpers/arrivalHarness.js';

let h: ArrivalHarness;
const { follow, mint, send } = {
  follow: (...a: Parameters<ArrivalHarness['follow']>) => h.follow(...a),
  mint: (...a: Parameters<ArrivalHarness['mint']>) => h.mint(...a),
  send: (...a: Parameters<ArrivalHarness['send']>) => h.send(...a),
};

beforeEach(async () => {
  h = await startArrivalHarness();
});

afterEach(async () => {
  await h.stop();
});

const SOURCE = 'x-forwarded-for';
const start = (cookie = '', host = HOST, method = 'GET') =>
  send(method, '/__gate/start', { host, cookie, [SOURCE]: '203.0.113.7' });

describe('where a sign-in begins', () => {
  it('gives this browser a secret and sends it to the portal with only the hash', async () => {
    const reply = await start();
    expect(reply.status).toBe(303);
    const cookie = cookieOf(reply);
    const secret = cookie.slice(`${TIE_COOKIE_NAME}=`.length);
    expect(cookie.startsWith(`${TIE_COOKIE_NAME}=`)).toBe(true);
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(String(reply.headers['set-cookie'])).toContain('HttpOnly; Secure; SameSite=Lax');
    expect(reply.headers.location).toBe(
      `${PORTAL_SIGN_IN_URL}?site=${HOST}&slot=${SLOT}&tie=${tieHashOf(secret)}`
    );
    expect(reply.headers.location).not.toContain(secret);
    expect(reply.headers['referrer-policy']).toBe('no-referrer');
  });

  it('keeps the secret a browser already holds, so a second tab does not break the first', async () => {
    const reply = await start(TIE_COOKIE);
    expect(cookieOf(reply)).toBe(TIE_COOKIE);
  });

  it('answers 404 for no trial, no key, a HEAD, or the routes switched off', async () => {
    expect((await start('', 'nobody.demo.example')).status).toBe(404);
    expect((await start('', HOST, 'HEAD')).status).toBe(404);
    await h.stop();
    h = await startArrivalHarness({}, false);
    expect((await start()).status).toBe(404);
  });
});

describe('a link works only in the browser that asked for it', () => {
  it('refuses another browser and leaves the link unspent for the right one', async () => {
    const token = mint();
    for (const cookie of ['', `${TIE_COOKIE_NAME}=${'U'.repeat(43)}`]) {
      const reply = await follow(token, HOST, { [SOURCE]: '203.0.113.50' }, cookie);
      expect(reply.status).toBe(401);
      expect(reply.headers['set-cookie']).toBeUndefined();
    }
    expect(await createFileLedger(h.ledgerDir).isUsed(jtiOf(token))).toBe(false);
    expect((await follow(token)).status).toBe(303);
  });

  it('refuses a signed link that names no browser', async () => {
    const reply = await follow(mint({ host: HOST, tie: '' }));
    expect(reply.status).toBe(401);
    expect(reply.headers['set-cookie']).toBeUndefined();
  });
});

describe('the arrival link', () => {
  it('spends nothing on a HEAD, and offers no form to post', async () => {
    const token = mint();
    const head = await send('HEAD', `/__gate/enter?t=${token}`, { host: HOST, cookie: TIE_COOKIE });
    expect(head.status).toBe(404);
    expect(
      (await send('POST', '/__gate/enter', { host: HOST, cookie: TIE_COOKIE }, `t=${token}`)).status
    ).toBe(404);
    expect(await createFileLedger(h.ledgerDir).isUsed(jtiOf(token))).toBe(false);
  });

  it('exchanges the token for a gate session and sends the owner on to Ghost admin', async () => {
    const token = mint();
    const reply = await follow(token);
    expect(reply.status).toBe(303);
    expect(reply.headers.location).toBe(`/ghost/?bl_break_glass=${encodeURIComponent(token)}`);
    const cookie = cookieOf(reply);
    expect(cookie.startsWith(`${COOKIE_NAME}=`)).toBe(true);
    const verify = await send('GET', VERIFY_PATH, { host: HOST, cookie });
    expect(verify.status).toBe(200);
  });

  it('refuses a replayed token: the second exchange is a 410 with no session', async () => {
    const token = mint();
    expect((await follow(token)).status).toBe(303);
    const replay = await follow(token);
    expect(replay.status).toBe(410);
    expect(replay.headers['set-cookie']).toBeUndefined();
    expect(replay.body).toContain('That link has already been used. A link works once.');
  });

  it('lets exactly one of simultaneous exchanges of one token through', async () => {
    const token = mint();
    const replies = await Promise.all(Array.from({ length: 12 }, () => follow(token)));
    expect(replies.filter((reply) => reply.status === 303)).toHaveLength(1);
    expect(replies.filter((reply) => reply.status === 410)).toHaveLength(11);
  });

  it('keeps a used token used for a ledger opened afresh over the same directory', async () => {
    const token = mint();
    expect((await follow(token)).status).toBe(303);
    expect(await createFileLedger(h.ledgerDir).isUsed(jtiOf(token))).toBe(true);
  });

  it('refuses an expired token, and one that expires before it is opened', async () => {
    const stale = mint({ host: HOST, iat: NOW_S - 400, exp: NOW_S - 100 });
    const reply = await follow(stale);
    expect(reply.status).toBe(401);
    expect(reply.body).toContain(
      'That link has expired. A link to your site lasts a short time and works once.'
    );

    const token = mint({ host: HOST, exp: NOW_S + 120 });
    h.now.ms += 121_000;
    const late = await follow(token);
    expect(late.status).toBe(401);
    expect(late.headers['set-cookie']).toBeUndefined();
  });

  it('refuses a token minted for another host, a forged one and a tampered one', async () => {
    const forged = generateKeyPair();
    const tokens = [
      mint({ host: OTHER_HOST }),
      mintInvitation(forged.privateKey, { host: HOST }, NOW_S),
      `${mint().slice(0, -3)}AAA`,
    ];
    for (const [index, token] of tokens.entries()) {
      const reply = await follow(token, HOST, { 'x-forwarded-for': `203.0.113.${20 + index}` });
      expect(reply.status).toBe(401);
      expect(reply.body).toContain(
        'That link did not work. Part of it may be missing: open it again from our email.'
      );
      expect(reply.headers['set-cookie']).toBeUndefined();
    }
  });

  it('refuses an unknown host', async () => {
    expect((await follow(mint(), 'nobody.demo.example')).status).toBe(401);
  });

  it('refuses a slot whose lease cannot be read, and leaves the link unspent', async () => {
    h.leases.delete(SLOT);
    const token = mint();
    expect((await follow(token)).status).toBe(401);
    expect(await createFileLedger(h.ledgerDir).isUsed(jtiOf(token))).toBe(false);
  });

  it('bounds invalid attempts per source with 429, and leaves other sources alone', async () => {
    const statuses: number[] = [];
    for (let i = 0; i <= MAX_INVALID_ATTEMPTS; i += 1) {
      statuses.push((await follow('garbage')).status);
    }
    expect(statuses.slice(0, MAX_INVALID_ATTEMPTS)).toEqual(Array(MAX_INVALID_ATTEMPTS).fill(401));
    const bounded = await follow('garbage');
    expect(bounded.status).toBe(429);
    expect(bounded.headers['retry-after']).toBeDefined();
    // A genuine link from the same source is not charged, so it is not refused by the bound.
    expect((await follow(mint())).status).toBe(303);
    // Another source is untouched.
    const elsewhere = await follow(mint(), HOST, { 'x-forwarded-for': '203.0.113.99' });
    expect(elsewhere.status).toBe(303);
  });

  it('refuses a request whose source cannot be established', async () => {
    const reply = await send('GET', '/__gate/enter?t=x', { host: HOST, 'x-forwarded-for': 'junk' });
    expect(reply.status).toBe(403);
  });

  it('never writes a token into the log', async () => {
    const token = mint();
    await follow(token);
    await follow(token);
    await follow(`${token}x`);
    expect(h.logs.length).toBeGreaterThan(0);
    for (const line of h.logs) expect(line).not.toContain(token.slice(0, 20));
  });

  it("checks each demo's link with that demo's own key, and no other's", async () => {
    const own = mintInvitation(otherKeys.privateKey, { host: OTHER_HOST }, NOW_S);
    expect((await follow(own, OTHER_HOST)).status).toBe(303);
    const borrowed = mintInvitation(keys.privateKey, { host: OTHER_HOST }, NOW_S);
    const reply = await follow(borrowed, OTHER_HOST, { 'x-forwarded-for': '203.0.113.90' });
    expect(reply.status).toBe(401);
    expect(reply.headers['set-cookie']).toBeUndefined();
  });

  it('answers a demo with no arrival key as it does when the route is off: a bare 404', async () => {
    const gated = h.slots.get(OTHER_HOST);
    if (gated === undefined) throw new Error('no fixture');
    h.slots.set(OTHER_HOST, {
      host: gated.host,
      slot: gated.slot,
      hash: gated.hash,
      hashId: gated.hashId,
    });
    expect((await follow(mint({ host: OTHER_HOST }), OTHER_HOST)).status).toBe(404);
    expect((await follow(mint({ host: OTHER_HOST }), OTHER_HOST)).status).toBe(404);
  });

  it('has no arrival route when it is not configured', async () => {
    await h.stop();
    h = await startArrivalHarness({}, false);
    expect((await follow(mint())).status).toBe(404);
    expect((await follow(mint())).status).toBe(404);
  });
});
