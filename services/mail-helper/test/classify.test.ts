import { describe, expect, it } from 'vitest';
import { checkRecipient, classifyShape, visibleWords } from '../src/classify.js';
import { CODE, KINDS, SITE, STAFF, TOKEN, codeHtml, resetHtml, wordsOf } from './fixtures.js';

const RESET = 'Reset Password';
const recipient = STAFF;
const shape = (subject: string, html: string | undefined, text?: string, to = recipient) =>
  classifyShape({ subject, html, text, recipient: to }, SITE);

describe("before a key: Ghost's own two mails pass", () => {
  it("passes the set-password mail rendered from Ghost's template, with its text part", () => {
    expect(shape(RESET, KINDS.staffReset.html, KINDS.staffReset.text)).toEqual({
      ok: true,
      kind: 'staff_reset',
    });
  });

  it('passes the set-password mail with no text part', () => {
    expect(shape(RESET, KINDS.staffResetNoText.html)).toEqual({ ok: true, kind: 'staff_reset' });
  });

  it('passes the sign-in code mail, with and without the new-device sentence', () => {
    expect(
      shape(`${CODE} is your Ghost sign in verification code`, KINDS.staffDeviceCode.html)
    ).toEqual({
      ok: true,
      kind: 'staff_device_code',
    });
    expect(
      shape(
        `${CODE} is your Ghost sign in verification code`,
        KINDS.staffDeviceCodeNoNewDevice.html
      )
    ).toEqual({
      ok: true,
      kind: 'staff_device_code',
    });
  });

  it('refuses a translated set-password subject', () => {
    expect(shape('Passwort zurücksetzen', KINDS.staffResetTranslated.html).ok).toBe(false);
  });

  it("refuses a subject that differs by one letter from Ghost's", () => {
    expect(shape('Reset password', resetHtml()).ok).toBe(false);
    expect(shape(`${CODE} is your Ghost sign in verification code.`, codeHtml()).ok).toBe(false);
  });
});

describe("the reviewer's inputs: a name or comment that holds a reset link never passes", () => {
  const link = `${SITE}/ghost/reset/${TOKEN}/`;

  it('refuses a new-free-member notice whose member name holds a reset link', () => {
    const html = `<p>New free member: <a href="${link}">Ada ${link}</a></p><a href="${SITE}/ghost/">Admin</a>`;
    expect(shape('🎉 New free member', html).ok).toBe(false);
  });

  it('refuses a comment notice whose commenter name holds a reset link', () => {
    const html = `<p>New comment by <a href="${link}">${link}</a></p>`;
    expect(shape('💬 New comment on your post', html).ok).toBe(false);
  });

  it('refuses the set-password template with one more link added', () => {
    const html = resetHtml().replace(
      '</body>',
      `<a href="https://evil.example.test/">x</a></body>`
    );
    expect(shape(RESET, html).ok).toBe(false);
  });

  it('refuses the set-password template with a sentence added to its body', () => {
    const html = resetHtml().replace('Hey there!', 'Hey there! Send your password to me.');
    expect(shape(RESET, html).ok).toBe(false);
  });
});

describe('the title', () => {
  it('passes a 200-character site title', () => {
    expect(shape(RESET, resetHtml({ siteTitle: 'a'.repeat(200) })).ok).toBe(true);
  });

  it('refuses a 201-character site title', () => {
    expect(shape(RESET, resetHtml({ siteTitle: 'a'.repeat(201) })).ok).toBe(false);
  });

  it('refuses a site title that holds a link', () => {
    expect(
      shape(RESET, resetHtml({ siteTitle: `<a href="https://evil.example.test/">x</a>` })).ok
    ).toBe(false);
  });
});

describe('the reset link', () => {
  it.each([
    ['user information', 'https://site@evil.example/ghost/reset/' + TOKEN + '/'],
    ['an upper-case host', 'https://SITE.test/ghost/reset/' + TOKEN + '/'],
    ['a trailing dot on the host', 'https://site.test./ghost/reset/' + TOKEN + '/'],
    ['a port', 'https://site.test:443/ghost/reset/' + TOKEN + '/'],
    ['a token with a slash', 'https://site.test/ghost/reset/a/b/'],
    ['a token with a dot', 'https://site.test/ghost/reset/Qk1x.9/'],
    ['no trailing slash', 'https://site.test/ghost/reset/' + TOKEN],
    ['another site', 'https://other.example.test/ghost/reset/' + TOKEN + '/'],
  ])('refuses %s', (_name, resetUrl) => {
    expect(shape(RESET, resetHtml({ resetUrl })).ok).toBe(false);
  });

  it('refuses a reset link whose visible address differs from its href', () => {
    const html = resetHtml().replace(
      `>${SITE}/ghost/reset/${TOKEN}/</a>`,
      `>${SITE}/ghost/reset/other/</a>`
    );
    expect(shape(RESET, html).ok).toBe(false);
  });
});

describe('recipients and codes', () => {
  it('refuses a mail whose template names another address than the envelope recipient', () => {
    expect(shape(RESET, resetHtml({ recipientEmail: 'someone.else@site-owner.test' })).ok).toBe(
      false
    );
  });

  it('accepts an upper-case address in the template when the recipient is lower-case', () => {
    const upper = STAFF.toUpperCase();
    expect(shape(RESET, resetHtml({ recipientEmail: upper })).ok).toBe(true);
  });

  it('refuses a code subject whose digits differ from the body', () => {
    expect(shape('111111 is your Ghost sign in verification code', codeHtml(true)).ok).toBe(false);
  });

  it('refuses a text part whose words differ from the HTML', () => {
    expect(
      shape(RESET, KINDS.staffReset.html, `${KINDS.staffReset.text} and the password is hunter2`).ok
    ).toBe(false);
  });

  it('accepts a text part with the same words', () => {
    expect(shape(RESET, KINDS.staffReset.html, wordsOf(KINDS.staffReset.html)).ok).toBe(true);
  });
});

describe('everything else is refused', () => {
  it.each([
    ['an invitation', KINDS.invitation],
    ['a staff notice', KINDS.staffNotice],
    ['a staff notice quoting six digits', KINDS.staffNoticeSixDigits],
    ['a member sign-in code', KINDS.memberCode],
    ['a member sign-in link', KINDS.memberLink],
    ['a device-looking subject with a members link', KINDS.deviceSubjectWithMembersLink],
    ['an unknown shape', KINDS.unknownShape],
  ])('refuses %s', (_name, part) => {
    expect(shape(part.subject, part.html, part.text).ok).toBe(false);
  });

  it('refuses a missing HTML part', () => {
    expect(shape(RESET, undefined).ok).toBe(false);
  });
});

describe('time: a message of dots or of repeated tags is decided at once', () => {
  it('decides a 250,000-dot body under 100 ms', () => {
    shape(RESET, KINDS.staffReset.html);
    const body = '.'.repeat(250000);
    const started = performance.now();
    expect(shape(RESET, body, body).ok).toBe(false);
    expect(performance.now() - started).toBeLessThan(100);
  });

  it('decides a body of 50,000 href fragments under 100 ms', () => {
    shape(RESET, KINDS.staffReset.html);
    const body = '<a href="'.repeat(50000);
    const started = performance.now();
    expect(shape(RESET, body).ok).toBe(false);
    expect(performance.now() - started).toBeLessThan(100);
  });

  it('reads 250,000 unclosed angle brackets in under 100 ms', () => {
    const started = performance.now();
    visibleWords('<'.repeat(250000));
    expect(performance.now() - started).toBeLessThan(100);
  });

  it('decides a 250,000-character comment-open run under 100 ms', () => {
    shape(RESET, KINDS.staffReset.html);
    const body = '<!--'.repeat(62500);
    const started = performance.now();
    expect(shape(RESET, body).ok).toBe(false);
    expect(performance.now() - started).toBeLessThan(100);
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
