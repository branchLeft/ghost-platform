import { describe, expect, it } from 'vitest';
import { portalRefusalPage } from '../src/shell/refusalWords.js';

const CODES = [
  'SIGN_IN_REFUSED',
  'UNAVAILABLE',
  'FORBIDDEN',
  'REFUSED',
  'TOO_LARGE',
  'BAD_REQUEST',
  'RATE_LIMITED',
  'NOT_FOUND',
  'METHOD_NOT_ALLOWED',
  'FAILED',
];

describe('the customer portal refusal page carries the approved words', () => {
  it('a turned-away log-in gets the approved heading and line, and the way out', () => {
    const page = portalRefusalPage('SIGN_IN_REFUSED', 'portal');
    expect(page).toContain('<h1>We could not log you in.</h1>');
    expect(page).toContain('A log-in lasts ten minutes and works once. Start again.');
    expect(page).toContain('<a href="/logout">Log out and try another log-in</a>');
  });

  it('the other refusals show the approved lines in place of the code', () => {
    expect(portalRefusalPage('NOT_FOUND', 'portal')).toContain(
      '<h1>That page is not here.</h1><p>The address may be mistyped, or the page may have moved.</p>'
    );
    expect(portalRefusalPage('RATE_LIMITED', 'portal')).toContain(
      '<h1>Too many tries.</h1><p>Wait a few minutes, then try again.</p>'
    );
    expect(portalRefusalPage('TOO_LARGE', 'portal')).toContain(
      '<h1>That was too much to send.</h1>'
    );
  });

  it('never mentions the admin console on the customer portal, for any refusal', () => {
    for (const code of CODES) {
      expect(portalRefusalPage(code, 'portal').toLowerCase()).not.toContain('admin');
    }
  });
});

describe('the admin console refusal page carries its own log-in line', () => {
  it('says which log-in the console takes, after the ten-minute line', () => {
    const page = portalRefusalPage('SIGN_IN_REFUSED', 'console');
    const ten = page.indexOf('A log-in lasts ten minutes and works once. Start again.');
    const which = page.indexOf(
      'The admin console takes only your admin log-in. A log-in made for a trial or a site does not work here.'
    );
    expect(ten).toBeGreaterThan(-1);
    expect(which).toBeGreaterThan(ten);
  });

  it('shows no console line for any other refusal', () => {
    expect(portalRefusalPage('NOT_FOUND', 'console')).not.toContain('takes only your admin log-in');
  });
});
