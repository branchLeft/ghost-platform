import { describe, expect, it } from 'vitest';
import { refusalPage } from '../src/frontdoor/refusalPage.js';
import { NO_TRIAL } from '../src/frontdoor/trialPage.js';
import { portalRefusalPage } from '../src/shell/portalRefusalPage.js';

describe('refusal pages reach a way out (dead ends A7 to A11)', () => {
  it('every front door refusal links home, under HOME_LINK_TEXT', () => {
    for (const code of ['NOT_FOUND', 'FAILED', 'SIGN_IN_REFUSED', 'FORBIDDEN']) {
      expect(refusalPage(code)).toContain('<a href="/">HOME_LINK_TEXT</a>');
    }
  });

  it('a wrong log-in on the front door says so, under WRONG_LOGIN_BODY', () => {
    expect(refusalPage('SIGN_IN_REFUSED')).toContain('<p>WRONG_LOGIN_BODY</p>');
    expect(refusalPage('NOT_FOUND')).not.toContain('WRONG_LOGIN_BODY');
  });

  it('the no-trial answer links to the trial request, not the account page', () => {
    expect(NO_TRIAL).toContain('<a href="/request">Request a trial</a>');
    expect(NO_TRIAL).not.toContain('/account');
  });

  it('console and tenant refusals say wrong log-in and give a log-out link', () => {
    const page = portalRefusalPage({ title: 'T', signOutLabel: 'Log out' });
    const refused = page('SIGN_IN_REFUSED');
    expect(refused).toContain('WRONG_LOGIN_BODY');
    expect(refused).toContain('<a href="/logout">LOG_OUT_LINK_TEXT</a>');
    expect(page('NOT_FOUND')).not.toContain('WRONG_LOGIN_BODY');
  });

  it('a holder with no site left is told so, under NO_SITE_FOR_LOGIN_BODY', () => {
    const page = portalRefusalPage({ title: 'T', signOutLabel: 'Log out' });
    expect(page('NO_SITE_FOR_LOGIN')).toContain('<p>NO_SITE_FOR_LOGIN_BODY</p>');
  });
});
