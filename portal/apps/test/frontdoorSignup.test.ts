import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  InvalidSignupError,
  InvalidSiteWordsError,
  InvalidTenantNameError,
  SignupAlreadyOpenError,
  SignupCapacityError,
  SignupErasureOwedError,
  TenantNameLookalikeError,
  TenantNameReservedError,
  TenantNameTakenError,
  type SiteWordsInput,
} from 'ghost-platform-portal-data/prospect';
import * as signup from '../src/frontdoor/signupRoute.js';
import { handleSignup, type SignupDeps } from '../src/frontdoor/signupRoute.js';
import { clearMutants, importSabotaged } from './sourceSabotage.js';

type SignupModule = typeof signup;

const SOURCE = 'frontdoor/signupRoute.ts';
const SIGNED_OUT_REFUSAL = `  if (verifiedSubject === undefined || verifiedAddress === undefined) {
    return { status: 401, body: SIGN_IN_REQUIRED };
  }`;
const SUBJECT_FROM_SESSION = 'await deps.ports.signUp(verifiedSubject, name, site);';
const SUBJECT = 'subject-of-a-visitor';
const ADDRESS = 'visitor@example.test';
const SIGNED_IN = { verifiedSubject: SUBJECT, verifiedAddress: ADDRESS };

interface Asked {
  subject: string;
  name: string;
  site: SiteWordsInput;
}
/** What the port is asked when the form carried a site name and neither of the words. */
const NO_WORDS = { publicationName: '', tagline: undefined };

/** A port that records what it was asked and answers, or refuses with, `outcome`. */
function deps(outcome: 'created' | 'repeat' | Error = 'created'): SignupDeps & {
  asked: Asked[];
} {
  const asked: Asked[] = [];
  return {
    asked,
    ports: {
      signUp: (subject, name, site) => {
        asked.push({ subject, name, site });
        return typeof outcome === 'string' ? Promise.resolve(outcome) : Promise.reject(outcome);
      },
    },
  };
}

beforeAll(clearMutants);
afterAll(clearMutants);

describe('the sign-up route', () => {
  it('refuses nobody signed in with 401 and asks the port nothing', async () => {
    const half = [
      { verifiedSubject: undefined, verifiedAddress: undefined },
      { verifiedSubject: SUBJECT, verifiedAddress: undefined },
      { verifiedSubject: undefined, verifiedAddress: ADDRESS },
    ];
    for (const who of half) {
      for (const method of ['GET', 'POST']) {
        const d = deps();
        const response = await handleSignup({ method, ...who, fields: { name: 'nice-name' } }, d);
        expect(response.status).toBe(401);
        expect(d.asked).toEqual([]);
      }
    }
  });

  it('shows a signed-in visitor a form of three inputs, only the tagline optional, and records nothing on a GET', async () => {
    const d = deps();
    const response = await handleSignup({ method: 'GET', ...SIGNED_IN, fields: {} }, d);
    expect(response.status).toBe(200);
    expect(response.body).toContain('action="/signup"');
    const inputs = (response.body.match(/<input [^>]*>/g) ?? []).map((input) => [
      /name="([^"]*)"/.exec(input)?.[1],
      /maxlength="([^"]*)"/.exec(input)?.[1],
      input.includes(' required'),
    ]);
    expect(inputs).toEqual([
      ['name', '64', true],
      ['publicationName', '100', true],
      ['tagline', '200', false],
    ]);
    expect(d.asked).toEqual([]);
  });

  it('sends the session subject, the name and the words as typed, and says it was received', async () => {
    const d = deps();
    const site = { publicationName: 'PLACEHOLDER & Söhne', tagline: '<PLACEHOLDER> tagline' };
    const response = await handleSignup(
      { method: 'POST', ...SIGNED_IN, fields: { name: 'Nice-Name', ...site } },
      d
    );
    expect(response.status).toBe(200);
    expect(response.body).toContain('SIGNUP_RECEIVED_BODY');
    expect(d.asked).toEqual([{ subject: SUBJECT, name: 'Nice-Name', site }]);
    expect(response.body).not.toContain('PLACEHOLDER');
  });

  it('sends nothing but the name and the words from the form, whatever else it carries', async () => {
    const d = deps();
    await handleSignup(
      {
        method: 'POST',
        ...SIGNED_IN,
        fields: {
          name: 'nice-name',
          subject: 'another-subject',
          host: 'app-t1',
          slot: '3',
          tier: 'ESSENTIAL',
          ring: 'entry',
          organisation: 'org-a',
          zitadelOrgId: 'org-a',
          kind: 'DEMO',
        },
      },
      d
    );
    expect(d.asked).toEqual([{ subject: SUBJECT, name: 'nice-name', site: NO_WORDS }]);
    expect(Object.keys(d.asked[0]?.site ?? {})).toEqual(['publicationName', 'tagline']);
  });

  it('answers a repeat exactly as the first sign-up', async () => {
    const first = await handleSignup(
      { method: 'POST', ...SIGNED_IN, fields: { name: 'nice-name' } },
      deps('created')
    );
    const again = await handleSignup(
      { method: 'POST', ...SIGNED_IN, fields: { name: 'nice-name' } },
      deps('repeat')
    );
    expect(again).toEqual(first);
  });

  it('answers a missing or empty name with 422 and asks the port nothing', async () => {
    for (const fields of [{}, { name: '' }, { name: undefined }]) {
      const d = deps();
      const response = await handleSignup({ method: 'POST', ...SIGNED_IN, fields }, d);
      expect(response.status).toBe(422);
      expect(d.asked).toEqual([]);
    }
  });

  it('answers a malformed name with 422 and the form again', async () => {
    const response = await handleSignup(
      { method: 'POST', ...SIGNED_IN, fields: { name: 'not a slug' } },
      deps(new InvalidTenantNameError())
    );
    expect(response.status).toBe(422);
    expect(response.body).toContain('SIGNUP_NAME_INVALID');
    expect(response.body).not.toContain('not a slug');
  });

  it('answers a refused publication name or tagline with 422 and the form, and never echoes it', async () => {
    const fields = { name: 'nice-name', publicationName: 'refused-word', tagline: 'refused-word' };
    for (const [field, message] of [
      ['publicationName', 'SIGNUP_PUBLICATION_NAME_INVALID'],
      ['tagline', 'SIGNUP_TAGLINE_INVALID'],
    ] as const) {
      const response = await handleSignup(
        { method: 'POST', ...SIGNED_IN, fields },
        deps(new InvalidSiteWordsError(field))
      );
      expect(response.status).toBe(422);
      expect(response.body).toContain(message);
      expect(response.body).toContain('action="/signup"');
      expect(response.body).not.toContain('refused-word');
    }
  });

  it('answers a taken, a reserved and a look-alike name with the same page', async () => {
    const pages = [];
    for (const refusal of [
      new TenantNameTakenError(),
      new TenantNameReservedError(),
      new TenantNameLookalikeError(),
    ]) {
      pages.push(
        await handleSignup(
          { method: 'POST', ...SIGNED_IN, fields: { name: 'nice-name' } },
          deps(refusal)
        )
      );
    }
    expect(pages[0]?.status).toBe(409);
    expect(pages[0]?.body).toContain('SIGNUP_NAME_UNAVAILABLE');
    expect(pages[1]).toEqual(pages[0]);
    expect(pages[2]).toEqual(pages[0]);
  });

  it('answers a second name from the same identity with 409', async () => {
    const response = await handleSignup(
      { method: 'POST', ...SIGNED_IN, fields: { name: 'nice-name' } },
      deps(new SignupAlreadyOpenError())
    );
    expect(response.status).toBe(409);
    expect(response.body).toContain('SIGNUP_OPEN_BODY');
  });

  it('answers someone who asked to be erased with 409 and a page of its own, and says nothing of the name', async () => {
    const response = await handleSignup(
      { method: 'POST', ...SIGNED_IN, fields: { name: 'nice-name' } },
      deps(new SignupErasureOwedError())
    );
    expect(response.status).toBe(409);
    expect(response.body).toContain('SIGNUP_ERASURE_OWED_BODY');
    expect(response.body).not.toContain('nice-name');
  });

  it('answers 503 when too many sign-ups are waiting, and says nothing of the name', async () => {
    const response = await handleSignup(
      { method: 'POST', ...SIGNED_IN, fields: { name: 'nice-name' } },
      deps(new SignupCapacityError())
    );
    expect(response.status).toBe(503);
    expect(response.body).toContain('SIGNUP_BUSY_BODY');
    expect(response.body).not.toContain('nice-name');
  });

  it('treats an identity the data layer refuses as signed out', async () => {
    const response = await handleSignup(
      { method: 'POST', ...SIGNED_IN, fields: { name: 'nice-name' } },
      deps(new InvalidSignupError())
    );
    expect(response.status).toBe(401);
  });

  it('answers 405 to any other method and asks the port nothing', async () => {
    const d = deps();
    const response = await handleSignup(
      { method: 'PUT', ...SIGNED_IN, fields: { name: 'nice-name' } },
      d
    );
    expect(response.status).toBe(405);
    expect(d.asked).toEqual([]);
  });

  it('lets any other port failure through, so the app answers 500 and does not claim it was received', async () => {
    await expect(
      handleSignup(
        { method: 'POST', ...SIGNED_IN, fields: { name: 'nice-name' } },
        deps(new Error('database down'))
      )
    ).rejects.toThrow('database down');
  });

  it('holds only placeholder copy: every word of every page is an ALL_CAPS token', async () => {
    const pages = [
      await handleSignup({ method: 'GET', ...SIGNED_IN, fields: {} }, deps()),
      await handleSignup({ method: 'POST', ...SIGNED_IN, fields: { name: 'nice-name' } }, deps()),
      await handleSignup(
        { method: 'POST', ...SIGNED_IN, fields: { name: 'x' } },
        deps(new InvalidTenantNameError())
      ),
      await handleSignup(
        { method: 'POST', ...SIGNED_IN, fields: { name: 'x' } },
        deps(new InvalidSiteWordsError('publicationName'))
      ),
      await handleSignup(
        { method: 'POST', ...SIGNED_IN, fields: { name: 'x' } },
        deps(new InvalidSiteWordsError('tagline'))
      ),
      await handleSignup(
        { method: 'POST', ...SIGNED_IN, fields: { name: 'x' } },
        deps(new TenantNameTakenError())
      ),
      await handleSignup(
        { method: 'POST', ...SIGNED_IN, fields: { name: 'x' } },
        deps(new SignupAlreadyOpenError())
      ),
      await handleSignup(
        { method: 'POST', ...SIGNED_IN, fields: { name: 'x' } },
        deps(new SignupCapacityError())
      ),
      await handleSignup(
        { method: 'GET', verifiedSubject: undefined, verifiedAddress: undefined, fields: {} },
        deps()
      ),
    ];
    for (const page of pages) {
      // Markup is not copy: drop the tags, and the form's own attribute values with them.
      const text = page.body.replace(/<[^>]*>/g, ' ');
      for (const word of text.split(/\s+/).filter((w) => w !== '')) {
        expect(word).toMatch(/^[A-Z][A-Z0-9_]*$/);
      }
    }
  });
});

describe('sabotage: the sign-up route', () => {
  it('refuses a mutation whose target is not in the module', async () => {
    await expect(
      importSabotaged<SignupModule>('signup-missing', 'no such text', 'x', SOURCE)
    ).rejects.toThrow(/exactly once/);
  });

  it('with the signed-in check removed, nobody signed in reaches the port: the 401 test would be red', async () => {
    const mutant = await importSabotaged<SignupModule>(
      'signup-no-check',
      SIGNED_OUT_REFUSAL,
      '',
      SOURCE
    );
    const d = deps();
    const response = await mutant.handleSignup(
      {
        method: 'POST',
        verifiedSubject: undefined,
        verifiedAddress: undefined,
        fields: { name: 'nice-name' },
      },
      d
    );
    expect(response.status).not.toBe(401);
    expect(d.asked).toHaveLength(1);
  });

  it('with the subject taken from the form, a visitor can sign up as another identity: the subject test would be red', async () => {
    const mutant = await importSabotaged<SignupModule>(
      'signup-form-subject',
      SUBJECT_FROM_SESSION,
      "await deps.ports.signUp(request.fields['subject'] ?? verifiedSubject, name, site);",
      SOURCE
    );
    const d = deps();
    await mutant.handleSignup(
      {
        method: 'POST',
        ...SIGNED_IN,
        fields: { name: 'nice-name', subject: 'another-subject' },
      },
      d
    );
    expect(d.asked).toEqual([{ subject: 'another-subject', name: 'nice-name', site: NO_WORDS }]);
  });
});
