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

describe('the refusal page carries only the approved words', () => {
  it('a turned-away log-in gets the approved heading and line, and the way out', () => {
    const page = portalRefusalPage('SIGN_IN_REFUSED', 'PublicPress');
    expect(page).toContain('<h1>We could not log you in.</h1>');
    expect(page).toContain('<p>A log-in lasts ten minutes and works once. Start again.</p>');
    expect(page).toContain('<a href="/logout">Log out</a>');
  });

  it('the other refusals show the approved lines in place of the code', () => {
    expect(portalRefusalPage('NOT_FOUND', 'PublicPress')).toContain(
      '<h1>That page is not here.</h1><p>The address may be mistyped, or the page may have moved.</p>'
    );
    expect(portalRefusalPage('RATE_LIMITED', 'PublicPress')).toContain(
      '<h1>Too many tries.</h1><p>Wait a few minutes, then try again.</p>'
    );
    expect(portalRefusalPage('TOO_LARGE', 'PublicPress')).toContain(
      '<h1>That was too much to send.</h1><p>Use a smaller logo or leave it out. Then send the form again.</p>'
    );
  });

  it('the server failure carries its full approved second line', () => {
    expect(portalRefusalPage('FAILED', 'PublicPress')).toContain(
      '<p>Try again in a few minutes. If it keeps happening, email info@branchleft.co.uk.</p>'
    );
  });

  it('shows no unapproved copy: no console line, no portal line, no extra log-out label', () => {
    for (const code of CODES) {
      const page = portalRefusalPage(code, 'OWNER_CONSOLE');
      expect(page).not.toContain('not sure why you ended up here');
      expect(page).not.toContain('Log out and try another log-in');
      expect(page).not.toContain('start.publicpress.co.uk');
    }
  });

  it('an unknown code shows as it is, escaped', () => {
    expect(portalRefusalPage('<b>X</b>', 'PublicPress')).toContain('<h1>&lt;b&gt;X&lt;/b&gt;</h1>');
  });
});
