import { describe, expect, it } from 'vitest';
import { parseProblemEmail } from '../src/frontdoor/config.js';
import type { DemoRequestChoices } from '../src/frontdoor/demoRequestPage.js';
import { handleDemoRequest } from '../src/frontdoor/demoRequestRoute.js';
import { handleSignup, type SignupDeps } from '../src/frontdoor/signupRoute.js';
import { ConfigError } from '../src/shell/config.js';
import { TRIAL_NOT_BACKED_UP_NOTE } from '../src/frontdoor/trialNote.js';

/** Example addresses only: `.invalid` never resolves, and no real person is named here. */
const SUPPORT = 'support@example.invalid';
const SIGNED_IN = {
  verifiedSubject: 'subject-of-a-visitor',
  verifiedAddress: 'visitor@example.invalid',
};

function deps(problemEmail?: string | undefined): SignupDeps {
  return {
    problemEmail,
    // The alpha owner gate refuses a no-trial sign-up for anyone else; this file tests the form.
    alphaOwnerSubject: SIGNED_IN.verifiedSubject,
    limit: () => ({ giveBack: () => undefined }),
    ports: { signUp: () => Promise.resolve('created') },
  };
}

describe('the trial note on the sign-up form', () => {
  it('shows the note and the problem line, with the address, before the first input', async () => {
    const page = (await handleSignup({ method: 'GET', ...SIGNED_IN, fields: {} }, deps(SUPPORT)))
      .body;
    expect(page).toContain(
      'Your trial site is not backed up. Keep a copy of anything you write on it.'
    );
    expect(page).toContain(`href="mailto:${SUPPORT}"`);
    const form = page.indexOf('<form');
    expect(
      page.indexOf('Your trial site is not backed up. Keep a copy of anything you write on it.')
    ).toBeGreaterThan(-1);
    expect(
      page.indexOf('Your trial site is not backed up. Keep a copy of anything you write on it.')
    ).toBeLessThan(form);
    expect(page.indexOf(`mailto:${SUPPORT}`)).toBeLessThan(form);
  });

  it('leaves the problem line out when the address is unset, and keeps the note', async () => {
    const page = (await handleSignup({ method: 'GET', ...SIGNED_IN, fields: {} }, deps())).body;
    expect(page).toContain(
      'Your trial site is not backed up. Keep a copy of anything you write on it.'
    );
    expect(page).not.toContain('mailto:');
    expect(page).not.toContain('PROBLEM_REPORT_LEAD');
  });

  it('shows the note again when a try is refused, so it is never missing from the form', async () => {
    const refused = await handleSignup({ method: 'POST', ...SIGNED_IN, fields: {} }, deps(SUPPORT));
    expect(refused.status).toBe(422);
    expect(refused.body).toContain(
      'Your trial site is not backed up. Keep a copy of anything you write on it.'
    );
    expect(refused.body).toContain(`mailto:${SUPPORT}`);
  });
});

describe('FRONTDOOR_PROBLEM_EMAIL', () => {
  it('is no address when the variable is unset or empty', () => {
    expect(parseProblemEmail(undefined)).toBeUndefined();
    expect(parseProblemEmail('')).toBeUndefined();
  });

  it('is the address when it is one plain address', () => {
    expect(parseProblemEmail(SUPPORT)).toBe(SUPPORT);
  });

  it('stops the process at start when it is not one plain address', () => {
    expect(() => parseProblemEmail('not an address')).toThrow(ConfigError);
    expect(() => parseProblemEmail('a@b@example.invalid')).toThrow(ConfigError);
  });
});

describe('the trial note on the trial request form', () => {
  const CHOICES: DemoRequestChoices = {
    themes: [],
    fonts: [],
    outletTypes: [{ slug: 'local-news', label: 'Local news' }],
    platforms: [{ slug: 'substack', label: 'Substack' }],
    logos: false,
  };
  const NOTE = 'Your trial site is not backed up. Keep a copy of anything you write on it.';
  const first = (problemEmail?: string) =>
    handleDemoRequest(
      { method: 'GET', ...SIGNED_IN, fields: {} },
      {
        ports: {
          submit: () => Promise.reject(new Error('not called on GET')),
          hasOpenRequest: () => Promise.resolve(false),
        },
        choices: CHOICES,
        logo: { verdicts: { check: () => Promise.reject(new Error('not called')) } } as never,
        problemEmail,
      }
    );

  it('shows the note and the problem line, with the address, before the first input', async () => {
    const page = (await first(SUPPORT)).body;
    expect(page).toContain(NOTE);
    expect(page).toContain(`href="mailto:${SUPPORT}"`);
    const form = page.indexOf('<form');
    expect(page.indexOf(NOTE)).toBeGreaterThan(-1);
    expect(page.indexOf(NOTE)).toBeLessThan(form);
    expect(page.indexOf(`mailto:${SUPPORT}`)).toBeLessThan(form);
  });

  it('keeps the note and leaves the problem line out when the address is unset', async () => {
    const page = (await first()).body;
    expect(page).toContain(NOTE);
    expect(page).not.toContain('mailto:');
  });
  it('shows the shared note constant that the sign-up form also shows', async () => {
    expect((await first(SUPPORT)).body).toContain(TRIAL_NOT_BACKED_UP_NOTE);
    const signup = await handleSignup({ method: 'GET', ...SIGNED_IN, fields: {} }, deps());
    expect(signup.body).toContain(TRIAL_NOT_BACKED_UP_NOTE);
  });
});
