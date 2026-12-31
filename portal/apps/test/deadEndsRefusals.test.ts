import { describe, expect, it } from 'vitest';
import { refusalPage } from '../src/frontdoor/refusalPage.js';
import { NO_TRIAL } from '../src/frontdoor/trialPage.js';
import { portalRefusalPage } from '../src/shell/portalRefusalPage.js';

describe('refusal pages reach a way out (dead ends A7 to A11)', () => {
  it('every front door refusal links home, under Home', () => {
    for (const code of ['NOT_FOUND', 'FAILED', 'SIGN_IN_REFUSED', 'FORBIDDEN']) {
      expect(refusalPage(code)).toContain('<a href="/">Home</a>');
    }
  });

  it('a wrong log-in on the front door says so, under That log-in does not match this site. Check the address you used, then start again.', () => {
    expect(refusalPage('SIGN_IN_REFUSED')).toContain(
      '<p>That log-in does not match this site. Check the address you used, then start again.</p>'
    );
    expect(refusalPage('NOT_FOUND')).not.toContain(
      'That log-in does not match this site. Check the address you used, then start again.'
    );
  });

  it('the no-trial answer links to the trial request, not the account page', () => {
    expect(NO_TRIAL).toContain('<a href="/request">Request a trial</a>');
    expect(NO_TRIAL).not.toContain('/account');
  });

  it('console and tenant refusals say wrong log-in and give a log-out link', () => {
    const page = portalRefusalPage({ title: 'T', signOutLabel: 'Log out' });
    const refused = page('SIGN_IN_REFUSED');
    expect(refused).toContain(
      'That log-in does not match this site. Check the address you used, then start again.'
    );
    expect(refused).toContain('<a href="/logout">Log out</a>');
    expect(page('NOT_FOUND')).not.toContain(
      'That log-in does not match this site. Check the address you used, then start again.'
    );
  });

  it('console and tenant refusals print no bare code above the words', () => {
    const page = portalRefusalPage({ title: 'T', signOutLabel: 'Log out' });
    expect(page('SIGN_IN_REFUSED')).not.toContain('<p>SIGN_IN_REFUSED</p>');
    expect(page('NOT_FOUND')).not.toContain('NOT_FOUND');
  });

  it('a front door refusal has no sign-out button, since it may reach someone not signed in', () => {
    expect(refusalPage('FAILED')).not.toContain('<form');
    expect(refusalPage('SIGN_IN_REFUSED')).not.toContain('<form');
  });

  it('a front door refusal keeps its links out of the address style for a ready site', () => {
    // shell.css styles `h1 + p + p > a:only-child`; the refusal's links must not be direct paragraphs after its heading.
    expect(refusalPage('NOT_FOUND')).toMatch(/<h1>[^<]*<\/h1><div class="refusal"><p>/);
    expect(refusalPage('NOT_FOUND')).not.toMatch(/<\/h1><p>/);
  });

  it('a holder with no site left is told so, under the approved no-site words', () => {
    const page = portalRefusalPage({ title: 'T', signOutLabel: 'Log out' });
    expect(page('NO_SITE_FOR_LOGIN')).toContain(
      '<p>There is no site on this log-in now. If you think that is wrong, email us at contact@branchleft.co.uk.</p>'
    );
  });
});
