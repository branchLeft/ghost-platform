import { describe, expect, it } from 'vitest';
import {
  DemoEndHeldError,
  DemoRequestErasureOwedError,
  InvalidSiteWordsError,
  InvalidTenantNameError,
  NoDemoToEndError,
  SignupAlreadyOpenError,
  SignupCapacityError,
  SignupErasureOwedError,
  TenantNameTakenError,
} from 'ghost-platform-portal-data/prospect';
import { ACCOUNT_RECEIVED, renderAccountForm } from '../src/frontdoor/accountPage.js';
import { DESCRIPTION_MIN } from '../src/frontdoor/demoRequestPage.js';
import { FACT_GATES, shownSentences } from '../src/frontdoor/factGates.js';
import { handleDemoRequest, RECEIVED_SENTENCES } from '../src/frontdoor/demoRequestRoute.js';
import { handleEnd } from '../src/frontdoor/endRoute.js';
import { handleProvision } from '../src/frontdoor/provisionRoute.js';
import { refusalPage } from '../src/frontdoor/refusalPage.js';
import { handleSignup } from '../src/frontdoor/signupRoute.js';
import formWords from './fixtures/approvedFormWords.json' with { type: 'json' };
import words from './fixtures/approvedPageWords.json' with { type: 'json' };

type Key = keyof typeof words;

/** What a reader sees of a page, as one line. */
const seen = (body: string): string =>
  body
    .replace(/<[^>]*>/g, ' ')
    .replaceAll('&#39;', "'")
    .replace(/\s+/g, ' ')
    .replace(/ ([.,])/g, '$1')
    .trim();
const said = (...keys: Key[]): string => keys.map((key) => words[key]).join(' ');

const WHO = { verifiedSubject: 'subject', verifiedAddress: 'visitor@example.test' };
const NOBODY = { verifiedSubject: undefined, verifiedAddress: undefined };
// A trial form filled in well enough to be submitted.
const TRIAL_CHOICES = {
  themes: [{ slug: 'casper', label: 'Casper' }],
  fonts: [{ slug: 'inter', label: 'Inter' }],
  outletTypes: [{ slug: 'local-news', label: 'Local news' }],
  platforms: [{ slug: 'substack', label: 'Substack' }],
  logos: false,
};
const TRIAL_FIELDS = {
  go: 'send',
  publicationName: 'NAME',
  description: 'D'.repeat(DESCRIPTION_MIN),
  accentColour: '#112233',
  theme: 'casper',
  font: 'inter',
  newToGhost: 'yes',
  importSource: 'substack',
  outletType: 'local-news',
  consent: 'yes',
};

const signUp = async (method: string, outcome?: Error, who: typeof WHO | typeof NOBODY = WHO) =>
  (
    await handleSignup(
      { method, ...who, fields: { name: 'nice-name' } },
      {
        ports: { signUp: () => (outcome ? Promise.reject(outcome) : Promise.resolve('created')) },
        limit: () => ({ giveBack: () => undefined }),
        // The configured owner is the signed-in person, so the gate passes and the page under test renders.
        alphaOwnerSubject: WHO.verifiedSubject,
      }
    )
  ).body;
const end = async (method: string, outcome?: Error, verifiedAddress?: string) =>
  (
    await handleEnd(
      { method, verifiedAddress },
      {
        ports: {
          requestEnd: () => (outcome ? Promise.reject(outcome) : Promise.resolve({ demoId: 'id' })),
        },
      }
    )
  ).body;
const record = async (publicationName?: string, verifiedAddress?: string) =>
  (
    await handleProvision(
      { method: 'GET', verifiedAddress },
      {
        ports: {
          ownRequest: () =>
            Promise.resolve(
              publicationName === undefined
                ? undefined
                : { demoId: 'id', publicationName, submittedAt: new Date(0) }
            ),
        },
      }
    )
  ).body;

describe('the front door pages say what the owner approved', () => {
  it('asks a signed-out visitor to log in, in the same words on each page', async () => {
    const page = await signUp('GET', undefined, NOBODY);
    expect(seen(page)).toBe(
      `${said('login-first.1', 'login-first.2')} Log in ${words['account.link']}`
    );
    expect(await record()).toBe(page);
    const form = await handleDemoRequest(
      { method: 'GET', ...NOBODY, fields: {} },
      {
        ports: {
          hasOpenRequest: () => Promise.resolve(false),
          submit: () => Promise.reject(new Error('not asked')),
        },
        choices: { themes: [], fonts: [], outletTypes: [], platforms: [], logos: false },
        logo: { verdicts: { getVerdict: () => Promise.resolve(undefined) } },
      }
    );
    expect(form.body).toBe(page);
  });

  it('ending a trial', async () => {
    const who = WHO.verifiedAddress;
    expect(seen(await end('GET'))).toBe(
      `${said('end-login.1', 'end-login.2')} Log in Make a log-in`
    );
    expect(seen(await end('GET', undefined, who))).toBe(
      said('end-ask.1', 'end-ask.2', 'end-ask.3')
    );
    expect(seen(await end('POST', undefined, who))).toBe(said('end-done.1', 'end-done.2'));
    expect(seen(await end('POST', new NoDemoToEndError(), who))).toBe(
      said('end-none.1', 'end-none.2')
    );
  });

  it('a trial that cannot end while the paid plan is asked for', async () => {
    const page = await end('POST', new DemoEndHeldError(), WHO.verifiedAddress);
    expect(seen(page)).toBe(said('trial-held.1', 'trial-held.2'));
  });

  it('the request on record', async () => {
    const who = WHO.verifiedAddress;
    expect(seen(await record('NAME', who))).toContain(said('record.1', 'record.2'));
    expect(seen(await record(undefined, who))).toBe(said('record-none.1', 'record-none.2'));
  });

  it('the paid sign-up', async () => {
    const form = seen(await signUp('GET'));
    const start = said('paid-form.1', 'paid-form.2', 'paid-form.note');
    const [name, publication, byline, tagline, send] = [
      words['paid-form.3'],
      formWords['form-about.1'],
      words['paid-byline.label'],
      words['paid-tagline.label'],
      words['paid-form.4'],
    ];
    expect(form).toBe([start, name, publication, byline, tagline, send].join(' '));
    // Each refusal stands before the box it is about.
    for (const [refusal, page] of [
      [
        new InvalidTenantNameError(),
        [start, words['paid-name.1'], name, publication, byline, tagline],
      ],
      [
        new TenantNameTakenError(),
        [start, words['paid-name.2'], name, publication, byline, tagline],
      ],
      [
        new InvalidSiteWordsError('publicationName'),
        [start, name, words['paid-publication.bad'], publication, byline, tagline],
      ],
      [
        new InvalidSiteWordsError('byline'),
        [start, name, publication, words['paid-byline.bad'], byline, tagline],
      ],
      [
        new InvalidSiteWordsError('tagline'),
        [start, name, publication, byline, words['paid-tagline.bad'], tagline],
      ],
    ] as const) {
      expect(seen(await signUp('POST', refusal))).toBe([...page, send].join(' '));
    }
    expect(seen(await signUp('POST', new SignupAlreadyOpenError()))).toBe(
      said('paid-open.1', 'paid-open.2')
    );
    expect(seen(await signUp('POST'))).toBe(said('paid-thanks.1', 'paid-thanks.2'));
  });

  it('asking for a log-in', () => {
    const form = renderAccountForm();
    expect(seen(form)).toContain(said('account.heading', 'account.body'));
    for (const key of ['address', 'given', 'family'] as const) {
      expect(form).toContain(`<label>${words[`account.${key}`]} <span class="required"`);
    }
    expect(seen(form)).toContain(`* ${formWords['form-head.3']}`);
    expect(form).toContain(`>${words['account.submit']}</button>`);
    expect(form).toContain(`<a href="/login">${words['account.have']}</a>`);
    for (const [field, key] of [
      ['address', 'account.bad-address'],
      ['givenName', 'account.no-given'],
      ['familyName', 'account.no-family'],
    ] as const) {
      expect(seen(renderAccountForm({}, field))).toContain(words[key]);
    }
    expect(seen(ACCOUNT_RECEIVED)).toBe(
      said('account.sent.heading', 'account.sent.body', 'account.sent.again')
    );
  });

  it('the page for somebody whose erasure is not finished', async () => {
    const page = await signUp('POST', new SignupErasureOwedError());
    expect(seen(page)).toBe(said('paid-owed.1', 'paid-owed.2'));
  });

  it('the same page for somebody asking for a trial', async () => {
    const { body } = await handleDemoRequest(
      { method: 'POST', ...WHO, fields: TRIAL_FIELDS },
      {
        ports: {
          hasOpenRequest: () => Promise.resolve(false),
          submit: () => Promise.reject(new DemoRequestErasureOwedError()),
        },
        choices: TRIAL_CHOICES,
        logo: { verdicts: { getVerdict: () => Promise.resolve(undefined) } },
      }
    );
    expect(seen(body)).toBe(said('trial-owed.1', 'trial-owed.2'));
  });

  it('the page after a trial is sent', async () => {
    const { status, body } = await handleDemoRequest(
      { method: 'POST', ...WHO, fields: TRIAL_FIELDS },
      {
        ports: {
          hasOpenRequest: () => Promise.resolve(false),
          submit: () => Promise.resolve({ demoId: 'demo-words' }),
        },
        choices: TRIAL_CHOICES,
        logo: { verdicts: { getVerdict: () => Promise.resolve(undefined) } },
      }
    );
    expect(status).toBe(200);
    // Every fact the sentences state is still false on the live system, so their sentences are held back.
    expect(seen(body)).toBe("Thank you. We're on it.");
  });

  it('holds back each sentence of the sent page whose fact is not yet true, and no approved word is changed', () => {
    for (const sentence of RECEIVED_SENTENCES) {
      expect(words['trial-received.1']).toContain(sentence.text);
    }
    expect(Object.values(FACT_GATES)).toEqual([false, false, false]);
    expect(shownSentences(RECEIVED_SENTENCES)).toEqual([]);
  });

  it('the page for a full register, with each place to follow behind its logo', async () => {
    const page = await signUp('POST', new SignupCapacityError());
    expect(seen(page)).toBe(said('paid-busy.1', 'paid-busy.2').replace(' <links>', ''));
    expect(page).toContain('<a href="https://blog.branchleft.co.uk/">branchLeft blog</a>');
    const logos = [...page.matchAll(/<a href="(https:[^"]+)" aria-label="(\w+)"><svg /g)];
    expect(logos.map((logo) => [logo[2], new URL(logo[1] ?? '').hostname])).toEqual([
      ['Bluesky', 'bsky.app'],
      ['LinkedIn', 'www.linkedin.com'],
      ['Medium', 'medium.com'],
      ['GitHub', 'github.com'],
    ]);
    // The page policy allows no style attribute and no picture from a file.
    expect(page).not.toMatch(/ style=|<img/);
  });

  it.each([
    ['SIGN_IN_REFUSED', 'wrong-login'],
    ['UNAVAILABLE', 'wrong-busy'],
    ['FORBIDDEN', 'wrong-elsewhere'],
    ['REFUSED', 'wrong-elsewhere'],
    ['NOT_FOUND', 'wrong-missing'],
    ['METHOD_NOT_ALLOWED', 'wrong-method'],
    ['FAILED', 'wrong-ours'],
    ['BAD_REQUEST', 'bad-address'],
  ] as const)('a refusal: %s', (code, key) => {
    const page = refusalPage(code);
    expect(seen(page)).toContain(said(`${key}.1`, `${key}.2`));
    expect(page).not.toContain(code);
  });

  it('a refusal: too many tries', () => {
    expect(seen(refusalPage('RATE_LIMITED'))).toContain(words['too-many']);
  });

  it('tells nobody to wait a few minutes for a limit that lasts a day', () => {
    const page = seen(refusalPage('TOO_MANY_TODAY'));
    expect(page).toContain(words['too-many-today']);
    expect(page).not.toMatch(/minutes|TOO_MANY/);
  });

  it('speaks of no logo while the form asks for none', () => {
    const page = seen(refusalPage('TOO_LARGE'));
    expect(page).toContain(words['wrong-large.1']);
    expect(page).not.toContain('logo');
  });
});
