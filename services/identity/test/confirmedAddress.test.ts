import { describe, expect, it } from 'vitest';
import { withConfirmedAddress } from '../src/confirmedAddress.js';
import type { Verdict } from '../src/tokens.js';

const ISSUER = 'https://id.example.test/';
const PASSED: Verdict = { ok: true, orgId: 'org-1', subject: 'user-1' };
const CONFIRMED = { sub: 'user-1', email: 'person@example.test', email_verified: true };
const REFUSED = { ok: false, reason: 'address is not confirmed' };

/** What the verifier says when the token check says `verdict` and the service answers `answer`. */
async function asked(answer: typeof fetch, verdict: Verdict = PASSED): Promise<Verdict> {
  const verifier = withConfirmedAddress(
    { verify: () => Promise.resolve(verdict) },
    { issuer: ISSUER, fetch: answer, timeoutMs: 50 }
  );
  return verifier.verify('the-token');
}

const answering =
  (body: unknown, status = 200): typeof fetch =>
  () =>
    Promise.resolve(Response.json(body, { status }));

describe('an address the sign-in service has confirmed', () => {
  it('is asked for with the token itself, and added to the verdict', async () => {
    const seen: { url: string; authorization: string | null }[] = [];
    const verdict = await asked((url, init) => {
      const authorization = new Headers(init?.headers).get('authorization');
      seen.push({ url: String(url), authorization });
      return Promise.resolve(Response.json(CONFIRMED));
    });
    expect(verdict).toEqual({ ...PASSED, address: 'person@example.test' });
    expect(seen).toEqual([
      { url: 'https://id.example.test/oidc/v1/userinfo', authorization: 'Bearer the-token' },
    ]);
  });

  it('is never asked for when the token itself is refused', async () => {
    let calls = 0;
    const refusal: Verdict = { ok: false, reason: 'token has expired' };
    const verdict = await asked(() => {
      calls += 1;
      return Promise.resolve(Response.json(CONFIRMED));
    }, refusal);
    expect(verdict).toEqual(refusal);
    expect(calls).toBe(0);
  });
});

describe('a refusal', () => {
  it.each([
    ['an address not confirmed', { ...CONFIRMED, email_verified: false }],
    ['a confirmation that is text', { ...CONFIRMED, email_verified: 'true' }],
    ['no word on confirmation', { sub: 'user-1', email: 'person@example.test' }],
    ['no address, as without the email scope', { sub: 'user-1' }],
    ['an empty address', { ...CONFIRMED, email: '' }],
    ['another person', { ...CONFIRMED, sub: 'user-2' }],
    ['no person', { email: 'person@example.test', email_verified: true }],
    ['nothing', null],
  ])('follows an answer with %s', async (_what, body) => {
    expect(await asked(answering(body))).toEqual(REFUSED);
  });

  it('follows a refusal from the service, an answer that is not JSON, and no connection', async () => {
    expect(await asked(answering(CONFIRMED, 401))).toEqual(REFUSED);
    expect(await asked(() => Promise.resolve(new Response('<p>no</p>')))).toEqual(REFUSED);
    expect(await asked(() => Promise.reject(new Error('unreachable')))).toEqual(REFUSED);
  });

  it('follows a service that does not answer in time', async () => {
    const silent: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    expect(await asked(silent)).toEqual(REFUSED);
  });
});
