import { describe, expect, it } from 'vitest';
import { parseExtensionContact, parseProblemEmail } from '../src/frontdoor/config.js';
import { handleSignup, type SignupDeps } from '../src/frontdoor/signupRoute.js';
import { ConfigError } from '../src/shell/config.js';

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

describe('the extension contact configuration', () => {
  it('is absent when neither variable is set, so /extension stays unmounted', () => {
    expect(parseExtensionContact({})).toBeUndefined();
  });

  it('takes one address and one https booking link together', () => {
    expect(
      parseExtensionContact({
        FRONTDOOR_CONTACT_ADDRESS: 'contact@example.invalid',
        FRONTDOOR_BOOKING_URL: 'https://book.example.invalid/call',
      })
    ).toEqual({
      address: 'contact@example.invalid',
      bookingUrl: 'https://book.example.invalid/call',
    });
  });

  it('refuses one of the two on its own, and a booking link that is not https', () => {
    expect(() => parseExtensionContact({ FRONTDOOR_CONTACT_ADDRESS: 'a@example.invalid' })).toThrow(
      ConfigError
    );
    expect(() =>
      parseExtensionContact({
        FRONTDOOR_CONTACT_ADDRESS: 'a@example.invalid',
        FRONTDOOR_BOOKING_URL: 'http://book.example.invalid',
      })
    ).toThrow(ConfigError);
  });
});
