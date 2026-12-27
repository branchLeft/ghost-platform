import { describe, expect, it } from 'vitest';
import { withOptionalIdentity } from '../src/optionalIdentity.js';
import type { Verdict } from '../src/tokens.js';

const ISSUER = 'https://id.example.test/';
const PASSED: Verdict = { ok: true, orgId: 'org-1', subject: 'user-1' };
const WHO = {
  sub: 'user-1',
  name: 'Ada Lovelace',
  email: 'ada@example.test',
  email_verified: true,
};

/** What the verifier says when the token check says `verdict` and the service answers `answer`. */
async function asked(answer: typeof fetch, verdict: Verdict = PASSED): Promise<Verdict> {
  const verifier = withOptionalIdentity(
    { verify: () => Promise.resolve(verdict) },
    { issuer: ISSUER, fetch: answer, timeoutMs: 50 }
  );
  return verifier.verify('the-token');
}

const answering =
  (body: unknown, status = 200): typeof fetch =>
  () =>
    Promise.resolve(Response.json(body, { status }));

describe('the name and the confirmed address the sign-in service gives', () => {
  it('are added to the verdict when the service gives them about the same person', async () => {
    expect(await asked(answering(WHO))).toEqual({
      ...PASSED,
      name: 'Ada Lovelace',
      address: 'ada@example.test',
    });
  });

  it('leave the address out when it is not confirmed, and keep the name', async () => {
    expect(await asked(answering({ ...WHO, email_verified: false }))).toEqual({
      ...PASSED,
      name: 'Ada Lovelace',
    });
  });

  it.each([
    ['no answer', () => Promise.reject(new Error('unreachable'))],
    ['a refusal', answering({}, 401)],
    ['nothing', answering(null)],
    ['another person', answering({ ...WHO, sub: 'user-2' })],
  ])('signs the person in without either claim on %s', async (_what, answer) => {
    expect(await asked(answer as typeof fetch)).toEqual(PASSED);
  });

  it('leaves out a blank name and keeps a confirmed address', async () => {
    expect(await asked(answering({ ...WHO, name: '   ' }))).toEqual({
      ...PASSED,
      address: 'ada@example.test',
    });
  });

  it('is never asked for when the token itself is refused', async () => {
    let calls = 0;
    const refusal: Verdict = { ok: false, reason: 'token has expired' };
    const verdict = await asked(() => {
      calls += 1;
      return Promise.resolve(Response.json(WHO));
    }, refusal);
    expect(verdict).toEqual(refusal);
    expect(calls).toBe(0);
  });
});
