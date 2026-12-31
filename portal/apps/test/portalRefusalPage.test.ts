import { describe, expect, it } from 'vitest';
import { portalRefusalPage } from '../src/shell/refusalWords.js';

const PORTAL = { kind: 'portal' } as const;
const CONSOLE = { kind: 'console', customerPortalUrl: 'https://portal.example.test' } as const;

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
    const page = portalRefusalPage('SIGN_IN_REFUSED', PORTAL);
    expect(page).toContain('<h1>We could not log you in.</h1>');
    expect(page).toContain('A log-in lasts ten minutes and works once. Start again.');
    expect(page).toContain('<a href="/logout">Log out and try another log-in</a>');
  });

  it('a turned-away log-in says which log-in the portal takes, as recorded', () => {
    const page = portalRefusalPage('SIGN_IN_REFUSED', PORTAL);
    expect(page).toContain(
      '<p>This portal is for the log-in that holds your PublicPress site. On a free trial, go to your trial page at start.publicpress.co.uk.</p>'
    );
  });

  it('the other refusals show the approved lines in place of the code', () => {
    expect(portalRefusalPage('NOT_FOUND', PORTAL)).toContain(
      '<h1>That page is not here.</h1><p>The address may be mistyped, or the page may have moved.</p>'
    );
    expect(portalRefusalPage('RATE_LIMITED', PORTAL)).toContain(
      '<h1>Too many tries.</h1><p>Wait a few minutes, then try again.</p>'
    );
    expect(portalRefusalPage('TOO_LARGE', PORTAL)).toContain('<h1>That was too much to send.</h1>');
  });

  it('never mentions the admin console on the customer portal, for any refusal', () => {
    for (const code of CODES) {
      expect(portalRefusalPage(code, PORTAL).toLowerCase()).not.toContain('admin');
    }
  });
});

describe('the admin console refusal page carries its own log-in line', () => {
  it('says what the console is, with the customer portal address as a link, as recorded', () => {
    const page = portalRefusalPage('SIGN_IN_REFUSED', CONSOLE);
    const ten = page.indexOf('A log-in lasts ten minutes and works once. Start again.');
    const which = page.indexOf(
      '<p>We\'re not sure why you ended up here, but this is the log-in for the PublicPress administration portal. You probably want to try to log in to our customer portal: <a href="https://portal.example.test">https://portal.example.test</a></p>'
    );
    expect(ten).toBeGreaterThan(-1);
    expect(which).toBeGreaterThan(ten);
  });

  it('shows no console line for any other refusal', () => {
    expect(portalRefusalPage('NOT_FOUND', CONSOLE)).not.toContain('not sure why you ended up here');
    expect(portalRefusalPage('SIGN_IN_REFUSED', PORTAL)).not.toContain(
      'not sure why you ended up here'
    );
  });
});
