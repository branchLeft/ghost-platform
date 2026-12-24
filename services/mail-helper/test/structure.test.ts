import { describe, expect, it } from 'vitest';
import { checkStructure } from '../src/structure.js';
import { CALLER, KINDS, MEMBER, STAFF, mime } from './fixtures.js';

const ok = (raw: string) => checkStructure(Buffer.from(raw, 'utf8'));

const base = () => mime({ to: STAFF, part: KINDS.staffReset });

describe('checkStructure: what Ghost sends passes', () => {
  it('passes the text-and-HTML pair Ghost sends for a set-password mail', () => {
    expect(ok(base())).toMatchObject({ ok: true });
  });

  it('passes an HTML-only mail, as Ghost sends for the sign-in code', () => {
    expect(ok(mime({ to: STAFF, part: KINDS.staffDeviceCode }))).toMatchObject({ ok: true });
  });
});

describe('checkStructure: headers', () => {
  it.each([
    ['Cc', `Cc: ${MEMBER}\r\n`],
    ['Bcc', `Bcc: ${MEMBER}\r\n`],
    ['Reply-To', `Reply-To: ${MEMBER}\r\n`],
    ['X-Anything', 'X-Anything: text\r\n'],
  ])('refuses a %s header', (_name, line) => {
    const raw = base().replace('\r\nSubject:', `\r\n${line}Subject:`);
    expect(ok(raw).ok).toBe(false);
  });

  it('refuses a second From, To, Subject, Date or Message-ID', () => {
    for (const name of ['From', 'To', 'Subject', 'Date', 'Message-ID']) {
      const raw = base().replace(
        /\r\n(?=Subject:|Date:|Message-ID:|From:|To:)/,
        `\r\n${name}: ${CALLER}\r\n`
      );
      expect(ok(raw).ok, name).toBe(false);
    }
  });

  it('refuses a missing Message-ID', () => {
    expect(ok(base().replace(/Message-ID:[^\r]*\r\n/, '')).ok).toBe(false);
  });

  it('refuses a From with two addresses', () => {
    expect(ok(base().replace(`<${CALLER}>`, `<${CALLER}>, <${MEMBER}>`)).ok).toBe(false);
  });

  it('refuses a header block with no blank line before the body', () => {
    expect(ok('From: a@b.test\r\nTo: c@d.test\r\nSubject: x').ok).toBe(false);
  });
});

describe('checkStructure: parts', () => {
  const boundary = 'bnd';
  const wrap = (parts: string[]) =>
    [
      `From: <${CALLER}>`,
      `To: ${STAFF}`,
      'Subject: Reset Password',
      'Date: Thu, 24 Dec 2026 12:00:00 +0000',
      'Message-ID: <x@example.test>',
      'MIME-Version: 1.0',
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      '',
      ...parts.flatMap((p) => [`--${boundary}`, p]),
      `--${boundary}--`,
      '',
    ].join('\r\n');

  const plain = ['Content-Type: text/plain; charset=utf-8', '', 'hello'].join('\r\n');
  const html = ['Content-Type: text/html; charset=utf-8', '', '<p>hello</p>'].join('\r\n');

  it('passes one text part and one HTML part', () => {
    expect(ok(wrap([plain, html])).ok).toBe(true);
  });

  it('refuses a second text part', () => {
    expect(ok(wrap([plain, html, plain])).ok).toBe(false);
  });

  it('refuses a second HTML part', () => {
    expect(ok(wrap([html, html])).ok).toBe(false);
  });

  it('refuses an attachment', () => {
    const attachment = [
      'Content-Type: application/pdf; name="a.pdf"',
      'Content-Disposition: attachment; filename="a.pdf"',
      'Content-Transfer-Encoding: base64',
      '',
      'JVBERi0=',
    ].join('\r\n');
    expect(ok(wrap([plain, html, attachment])).ok).toBe(false);
  });

  it('refuses an inline text part with a disposition', () => {
    const inline = ['Content-Type: text/plain', 'Content-Disposition: inline', '', 'hello'].join(
      '\r\n'
    );
    expect(ok(wrap([inline, html])).ok).toBe(false);
  });

  it('refuses a calendar part', () => {
    const cal = ['Content-Type: text/calendar', '', 'BEGIN:VCALENDAR'].join('\r\n');
    expect(ok(wrap([plain, html, cal])).ok).toBe(false);
  });

  it('refuses a nested multipart', () => {
    const nested = [
      'Content-Type: multipart/mixed; boundary="inner"',
      '',
      '--inner',
      plain,
      '--inner--',
    ].join('\r\n');
    expect(ok(wrap([nested, html])).ok).toBe(false);
  });

  it('refuses a text part before the first delimiter', () => {
    expect(ok(`preamble text\r\n${wrap([plain, html])}`).ok).toBe(false);
  });
});
