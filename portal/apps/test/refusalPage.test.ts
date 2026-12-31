import { describe, expect, it } from 'vitest';
import { refusalPage } from '../src/frontdoor/refusalPage.js';

describe('the sign-up site refusal page carries the approved words', () => {
  it('a turned-away log-in says which log-in goes here, after the ten-minute line', () => {
    const page = refusalPage('SIGN_IN_REFUSED');
    const ten = page.indexOf('A log-in lasts ten minutes and works once. Start again.');
    const which = page.indexOf('Use the log-in you made for your trial or your sign-up.');
    expect(ten).toBeGreaterThan(-1);
    expect(which).toBeGreaterThan(ten);
  });

  it('every refusal page ends with a way back to the home page, under the Home word the owner approved', () => {
    for (const code of ['SIGN_IN_REFUSED', 'NOT_FOUND', 'FAILED']) {
      expect(refusalPage(code)).toContain('<a href="/">Home</a>');
    }
  });

  it('never mentions the admin console to someone on the sign-up site', () => {
    for (const code of ['SIGN_IN_REFUSED', 'UNAVAILABLE', 'BAD_REQUEST', 'NOT_FOUND']) {
      expect(refusalPage(code).toLowerCase()).not.toContain('admin');
    }
  });
});
