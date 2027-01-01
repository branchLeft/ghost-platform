import { describe, expect, it } from 'vitest';
import { refusalPage } from '../src/frontdoor/refusalPage.js';
import { NO_TRIAL } from '../src/frontdoor/trialPage.js';
import { portalRefusalPage } from '../src/shell/portalRefusalPage.js';

describe('refusal pages carry no unapproved copy slot (dead ends A7 to A11)', () => {
  it('a front door refusal shows only the approved words, with no ALL_CAPS slot', () => {
    for (const code of ['NOT_FOUND', 'FAILED', 'SIGN_IN_REFUSED', 'FORBIDDEN']) {
      expect(refusalPage(code)).not.toMatch(/HOME_LINK_TEXT|WRONG_LOGIN_BODY/);
    }
  });

  it('a front door refusal keeps the Home link main gives it', () => {
    expect(refusalPage('NOT_FOUND')).toContain('<a href="/">Home</a>');
  });

  it('a wrong log-in on the front door keeps the approved log-in wording only', () => {
    expect(refusalPage('SIGN_IN_REFUSED')).toContain(
      'A log-in lasts ten minutes and works once. Start again.'
    );
    expect(refusalPage('SIGN_IN_REFUSED')).not.toContain('WRONG_LOGIN_BODY');
  });

  it('the no-trial answer offers the request page, not the account page', () => {
    expect(NO_TRIAL).toContain('<a href="/request">Request a trial</a>');
    expect(NO_TRIAL).not.toContain('/account');
  });

  it('console and tenant refusals show the code with no unapproved slot', () => {
    const page = portalRefusalPage({ title: 'T', signOutLabel: 'Log out' });
    for (const code of ['SIGN_IN_REFUSED', 'NOT_FOUND', 'NO_SITE_FOR_LOGIN']) {
      expect(page(code)).toContain(`<p>${code}</p>`);
      expect(page(code)).not.toMatch(/WRONG_LOGIN_BODY|NO_SITE_FOR_LOGIN_BODY|LOG_OUT_LINK_TEXT/);
    }
  });
});
