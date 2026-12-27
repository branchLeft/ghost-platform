import { describe, expect, it } from 'vitest';
import {
  buildMail,
  checkRecipient,
  findResetLink,
  findSignInCode,
  ghostMailFor,
  type OutMail,
} from '../src/ghost-mail.js';
import {
  CODE,
  RESET_LINK,
  SENDER,
  SITE,
  STAFF,
  TOKEN,
  codeMail,
  resetMail,
  staffNoticeMail,
} from './fixtures.js';

const NOW = new Date('2026-12-24T12:00:00Z');
const ID = '<fixed-id@site.test>';
const render = (out: OutMail) =>
  buildMail(out, { from: SENDER, host: 'site.test', to: STAFF, now: NOW, messageId: ID });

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

describe('findResetLink: exactly one link of the form <site>/ghost/reset/<token>/', () => {
  const html = (...links: string[]) => links.map((l) => `<a href="${l}">${l}</a>`).join('');

  it('finds one link, in the HTML and in the text, given twice', () => {
    expect(
      findResetLink(html(RESET_LINK, RESET_LINK), `${RESET_LINK}\n\n${RESET_LINK}`, SITE)
    ).toEqual({
      ok: true,
      value: RESET_LINK,
    });
  });

  it('refuses two different links for this site', () => {
    const other = `${SITE}/ghost/reset/AAAA/`;
    expect(findResetLink(html(RESET_LINK, other), '', SITE)).toEqual({
      ok: false,
      reason: 'reset_link_ambiguous',
    });
  });

  it('refuses when there is no link for this site', () => {
    expect(findResetLink('<p>nothing</p>', 'nothing', SITE)).toEqual({
      ok: false,
      reason: 'reset_link_missing',
    });
  });

  it('does not count a link to another host, or a look-alike host, or plain http', () => {
    for (const bad of [
      `https://evil.example.test/ghost/reset/${TOKEN}/`,
      `https://site.test.evil.example/ghost/reset/${TOKEN}/`,
      `http://site.test/ghost/reset/${TOKEN}/`,
      `xhttps://site.test/ghost/reset/${TOKEN}/`,
    ]) {
      expect(findResetLink(html(bad), bad, SITE), bad).toEqual({
        ok: false,
        reason: 'reset_link_missing',
      });
    }
  });

  it("accepts the token alphabet of Ghost's encoder and refuses anything else in it", () => {
    expect(findResetLink(html(`${SITE}/ghost/reset/AZaz09_-/`), '', SITE).ok).toBe(true);
    expect(findResetLink(html(`${SITE}/ghost/reset/AB+CD/`), '', SITE).ok).toBe(false);
    expect(findResetLink(html(`${SITE}/ghost/reset/ABCD==/`), '', SITE).ok).toBe(false);
  });

  it('caps the token at 512 characters', () => {
    const at = `${SITE}/ghost/reset/${'A'.repeat(512)}/`;
    const over = `${SITE}/ghost/reset/${'A'.repeat(513)}/`;
    expect(findResetLink(html(at), '', SITE).ok).toBe(true);
    expect(findResetLink(html(over), '', SITE).ok).toBe(false);
  });

  it('refuses a link whose path goes on past the trailing slash', () => {
    const extended = `${SITE}/ghost/reset/${TOKEN}/extra`;
    expect(findResetLink(html(extended), '', SITE).ok).toBe(false);
  });
});

describe("findSignInCode: the code is the English subject's six digits, and the body shows only that code", () => {
  it('finds the code in the subject and in the one code element of a German body', () => {
    expect(
      findSignInCode(`${CODE} is your Ghost sign in verification code`, codeMail().html ?? '')
    ).toEqual({
      ok: true,
      value: CODE,
    });
  });

  it('refuses a body that shows a different six-digit code', () => {
    const html = `<h2>${CODE}</h2><h2>111222</h2>`;
    expect(findSignInCode(`${CODE} is your Ghost sign in verification code`, html)).toEqual({
      ok: false,
      reason: 'code_ambiguous',
    });
  });

  it('refuses a body with no code element', () => {
    expect(findSignInCode(`${CODE} is your Ghost sign in verification code`, '<p>hi</p>')).toEqual({
      ok: false,
      reason: 'code_missing',
    });
  });

  it('refuses a code that is not exactly six digits', () => {
    expect(
      findSignInCode(`12345 is your Ghost sign in verification code`, `<h2>12345</h2>`).ok
    ).toBe(false);
    expect(
      findSignInCode(`1234567 is your Ghost sign in verification code`, `<h2>1234567</h2>`).ok
    ).toBe(false);
  });
});

describe('ghostMailFor: what goes out is a fixed mail, built from the link or code only', () => {
  it("turns Ghost's set-password mail into the fixed reset mail, byte for byte", () => {
    const out = ghostMailFor(
      { subject: 'Reset Password', html: resetMail().html, text: resetMail().text },
      SITE
    );
    expect(out.ok).toBe(true);
    expect(out.ok && render(out.value)).toBe(
      [
        `From: ${SENDER}`,
        `To: ${STAFF}`,
        'Subject: Reset Password',
        `Date: ${NOW.toUTCString()}`,
        `Message-ID: ${ID}`,
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=utf-8',
        'Content-Transfer-Encoding: 7bit',
        '',
        'Hey there!',
        '',
        'You can use this link to create a new password for your account on site.test:',
        '',
        RESET_LINK,
        '',
        'If you have any trouble, you should contact your site administrator for help.',
        '',
      ].join('\r\n')
    );
  });

  it('turns a translated sign-in mail into the fixed code mail, with the English subject', () => {
    const m = codeMail();
    const out = ghostMailFor({ subject: m.subject, html: m.html, text: m.text }, SITE);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const bytes = render(out.value);
    expect(bytes).toContain(`Subject: ${CODE} is your Ghost sign in verification code\r\n`);
    expect(bytes).toContain(
      'For security verification, enter the code below to sign in to site.test:'
    );
    expect(bytes).not.toMatch(/Anmeld|Sicherheit|Bestätigung/);
  });

  it('keeps the site title out: a title with &, " and < never reaches the output', () => {
    const m = resetMail();
    const out = ghostMailFor({ subject: m.subject, html: m.html, text: m.text }, SITE);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const bytes = render(out.value);
    for (const piece of ['Tom', 'Jerry', 'Daily', 'Beta', '&', '"', '<Beta>']) {
      expect(bytes).not.toContain(piece);
    }
  });

  it('drops an attachment, an extra sentence and every other link: none of it is in the bytes', () => {
    const m = resetMail([RESET_LINK, `https://evil.example.test/x`], {
      text: `${resetMail().text}\nthe password is hunter2`,
      attachments: [{ filename: 'x.txt', content: 'SECRET-ATTACHMENT' }],
    });
    const out = ghostMailFor({ subject: m.subject, html: m.html, text: m.text }, SITE);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const bytes = render(out.value);
    expect(bytes).toContain(RESET_LINK);
    for (const extra of ['hunter2', 'SECRET-ATTACHMENT', 'evil.example.test', 'x.txt']) {
      expect(bytes).not.toContain(extra);
    }
  });

  it('refuses a reset mail with two different links for this site', () => {
    const m = resetMail([RESET_LINK, `${SITE}/ghost/reset/ZZZZ/`]);
    expect(ghostMailFor({ subject: m.subject, html: m.html, text: m.text }, SITE)).toEqual({
      ok: false,
      reason: 'reset_link_ambiguous',
    });
  });

  it('refuses a staff notice: no link, no code', () => {
    const m = staffNoticeMail();
    expect(ghostMailFor({ subject: m.subject, html: m.html, text: m.text }, SITE)).toEqual({
      ok: false,
      reason: 'reset_link_missing',
    });
  });

  it('refuses a code-shaped subject whose body shows another code', () => {
    const m = codeMail('482913');
    const out = ghostMailFor(
      {
        subject: `482913 is your Ghost sign in verification code`,
        html: (m.html ?? '').replace('482913', '999111'),
      },
      SITE
    );
    expect(out).toEqual({ ok: false, reason: 'code_ambiguous' });
  });

  it('finishes quickly on hostile input of the largest size the server lets through', () => {
    const spaces = `>${' '.repeat(5000)}`.repeat(50);
    const links = `${SITE}/ghost/reset/${'A'.repeat(600)}`.repeat(400);
    const started = Date.now();
    ghostMailFor({ subject: 'Reset Password', html: spaces + links, text: links }, SITE);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
