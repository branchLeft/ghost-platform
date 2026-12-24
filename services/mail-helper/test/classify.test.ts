import { describe, expect, it } from 'vitest';
import { classifyShape, checkRecipient, extractLinks } from '../src/classify.js';
import { KINDS, SITE } from './fixtures.js';

describe('classifyShape: the two kinds that pass before a key', () => {
  it('passes a staff set-password (reset) mail, whatever its subject language', () => {
    expect(classifyShape(KINDS.staffReset, SITE)).toEqual({ ok: true, kind: 'staff_reset' });
    expect(classifyShape(KINDS.staffResetTranslated, SITE)).toEqual({
      ok: true,
      kind: 'staff_reset',
    });
  });

  it('passes a staff device verification code: six digits, English subject, no members link', () => {
    expect(classifyShape(KINDS.staffDeviceCode, SITE)).toEqual({
      ok: true,
      kind: 'staff_device_code',
    });
  });
});

describe('classifyShape: every other kind is refused', () => {
  it.each([
    ['an invitation (its invitee is not staff yet)', KINDS.invitation],
    ['a staff notice with an emoji subject', KINDS.staffNotice],
    ['a staff notice that quotes six digits', KINDS.staffNoticeSixDigits],
    ['a member sign-in code', KINDS.memberCode],
    ['a member sign-in link', KINDS.memberLink],
    ['a reset link to another site address', KINDS.resetToOtherSite],
    ['a device-looking subject with a members link', KINDS.deviceSubjectWithMembersLink],
    ['an unknown shape', KINDS.unknownShape],
  ])('refuses %s', (_name, part) => {
    const verdict = classifyShape(part, SITE);
    expect(verdict.ok).toBe(false);
  });

  it('refuses a device-looking subject with extra words', () => {
    expect(
      classifyShape(
        { subject: '482913 is your Ghost sign in verification code (copy)', html: '' },
        SITE
      ).ok
    ).toBe(false);
  });

  it('refuses a body with two reset links to this site', () => {
    const html = `<a href="${SITE}/ghost/reset/AAA/">a</a><a href="${SITE}/ghost/reset/BBB/">b</a>`;
    expect(classifyShape({ subject: 'Reset Password', html }, SITE).ok).toBe(false);
  });

  it('refuses a reset link without the trailing slash Ghost always writes', () => {
    expect(
      classifyShape({ subject: 'Reset Password', html: `${SITE}/ghost/reset/AAA` }, SITE).ok
    ).toBe(false);
  });
});

describe('extractLinks', () => {
  it('reads href values and bare URLs in the text part, without trailing punctuation', () => {
    const links = extractLinks({
      subject: 's',
      text: `see ${SITE}/ghost/reset/AAA/.`,
      html: `<a href="mailto:a@b.test">x</a>`,
    });
    expect(links).toEqual(expect.arrayContaining([`${SITE}/ghost/reset/AAA/`, 'mailto:a@b.test']));
  });
});

describe('checkRecipient', () => {
  it('lower-cases an upper-case staff address', () => {
    expect(checkRecipient('Staff.One@Site-Owner.TEST')).toEqual({
      ok: true,
      address: 'staff.one@site-owner.test',
    });
  });

  it('refuses a non-ASCII address', () => {
    expect(checkRecipient('stäff@site.test')).toEqual({ ok: false, reason: 'recipient_not_ascii' });
  });

  it('refuses something that is not one plain address', () => {
    expect(checkRecipient('no-at-sign')).toEqual({ ok: false, reason: 'recipient_malformed' });
    expect(checkRecipient('a b@site.test')).toEqual({ ok: false, reason: 'recipient_malformed' });
    expect(checkRecipient('a@b@site.test')).toEqual({ ok: false, reason: 'recipient_malformed' });
  });
});
