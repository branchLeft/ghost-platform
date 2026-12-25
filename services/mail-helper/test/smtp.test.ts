import { afterEach, describe, expect, it } from 'vitest';
import { startHelper, type Helper } from './harness.js';
import {
  CALLER,
  CALLER_NAME,
  CODE,
  MEMBER,
  RESET_LINK,
  SENDER,
  SITE,
  STAFF,
  TOKEN,
  build,
  codeMail,
  invitationMail,
  memberCodeMail,
  resetMail,
  staffNoticeMail,
} from './fixtures.js';

const KEY = { mailgun_api_key: 'key-TEST-ONLY', mailgun_domain: 'mg.example.test' };
let h: Helper | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

/**
 * A COPY of the spool's sender rule (services/mailgun-shim/src/senderAuthorization.ts, boundSender), not an import:
 * a relative import would reach into another package whose dependencies this package does not install.
 * It accepts only a From mailbox whose domain is the sending domain and whose local part is the bound one, and
 * an envelope sender that is the same address. Keep it in step with the spool's rule.
 */
function boundSenderCopy(
  raw: string,
  envelopeFrom: string | false,
  domain: string,
  local: string
): boolean {
  const header = raw.split('\r\n').find((line) => line.startsWith('From: '));
  const m = header?.match(/^From: ([^\s<>",@]+)@([^\s<>",@]+)$/);
  if (!m || envelopeFrom === false) return false;
  return m[2] === domain && m[1] === local && envelopeFrom === `${local}@${domain}`;
}

/** The message the spool must receive for a set-password mail: Ghost's words, our headers, one link. */
function expectedReset(to: string, link = RESET_LINK): string[] {
  return [
    `From: ${SENDER}`,
    `To: ${to}`,
    'Subject: Reset Password',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 7bit',
    '',
    'Hey there!',
    '',
    'You can use this link to create a new password for your account on site.test:',
    '',
    link,
    '',
    'If you have any trouble, you should contact your site administrator for help.',
  ];
}

/** The fixed headers and body of what the spool received, without the two values the helper makes per message. */
function sentShape(raw: string): string[] {
  return raw
    .split('\r\n')
    .filter((line) => !line.startsWith('Date: ') && !line.startsWith('Message-ID: '))
    .filter((line, i, all) => !(i === all.length - 1 && line === ''));
}

describe("before a key: only Ghost's staff reset link and staff sign-in code pass to the spool, as a fixed mail", () => {
  it("passes Ghost's set-password mail, with its Sender header, title escapes and text, and sends only the fixed mail", async () => {
    h = await startHelper();
    h.db.users.push(STAFF);
    const r = await h.send(CALLER, [STAFF], await build(resetMail()));
    expect(r.accepted).toBe(true);
    expect(h.spool.records).toHaveLength(1);
    expect(h.spool.records[0]!.to).toEqual([STAFF]);
    expect(sentShape(h.spool.records[0]!.raw)).toEqual(expectedReset(STAFF));
    expect(h.mailgun.calls).toHaveLength(0);
  });

  it('sends from the sending address in both the header and MAIL FROM, for a site at its own domain', async () => {
    const link = `https://paper.example/ghost/reset/${TOKEN}/`;
    h = await startHelper({ siteUrl: 'https://paper.example', senderAddress: SENDER });
    h.db.users.push(STAFF);
    const r = await h.send(CALLER, [STAFF], await build(resetMail([link])));
    expect(r.accepted).toBe(true);
    expect(h.spool.records).toHaveLength(1);
    const sent = h.spool.records[0]!;
    expect(sent.from).toBe(SENDER);
    expect(sent.raw.split('\r\n')).toContain(`From: ${SENDER}`);
    expect(sent.raw).not.toContain('noreply@');
    expect(boundSenderCopy(sent.raw, sent.from, 'slug.sites.example', 'hello')).toBe(true);
  });

  it('passes a translated staff sign-in code, and sends the English subject with the code only', async () => {
    h = await startHelper();
    h.db.users.push(STAFF);
    const r = await h.send(CALLER, [STAFF], await build(codeMail()));
    expect(r.accepted).toBe(true);
    expect(h.spool.records).toHaveLength(1);
    const raw = h.spool.records[0]!.raw;
    expect(raw).toContain(`Subject: ${CODE} is your Ghost sign in verification code\r\n`);
    expect(raw).toContain(`\r\n${CODE}\r\n`);
    expect(raw).not.toMatch(/Anmeld|Sicherheit/);
  });

  it("sends nothing of the caller's name, reply-to or attachment to the spool", async () => {
    h = await startHelper();
    h.db.users.push(STAFF);
    const raw = await build({
      ...resetMail(),
      from: `"${CALLER_NAME}" <${CALLER}>`,
      replyTo: 'support@example.test',
      attachments: [{ filename: 'note.txt', content: 'ATTACHED-NOTE' }],
    });
    await h.send(CALLER, [STAFF], raw);
    const sent = h.spool.records[0]!.raw;
    expect(sent).not.toContain(CALLER_NAME);
    expect(sent).not.toContain(CALLER);
    expect(sent).not.toContain('support@example.test');
    expect(sent).not.toContain('ATTACHED-NOTE');
    expect(sent).not.toMatch(/Sender:|Reply-To:|Cc:|Bcc:/);
  });

  it('passes the one link when the mail repeats it, and when it also names another host', async () => {
    h = await startHelper();
    h.db.users.push(STAFF);
    const r = await h.send(
      CALLER,
      [STAFF],
      await build(resetMail([RESET_LINK, 'https://evil.example.test/ghost/reset/AAAA/']))
    );
    expect(r.accepted).toBe(true);
    expect(sentShape(h.spool.records[0]!.raw)).toEqual(expectedReset(STAFF));
    expect(h.spool.records[0]!.raw).not.toContain('evil.example.test');
  });

  it('passes a staff address written in upper case, and sends it in lower case', async () => {
    h = await startHelper();
    h.db.users.push(STAFF);
    const r = await h.send(CALLER, [STAFF.toUpperCase()], await build(resetMail()));
    expect(r.accepted).toBe(true);
    expect(h.spool.records[0]!.to).toEqual([STAFF]);
  });

  it.each([
    ['a member sign-in code', () => memberCodeMail(), MEMBER],
    ['an invitation to a non-staff invitee', () => invitationMail(), MEMBER],
    ['a staff notice', () => staffNoticeMail(), STAFF],
    [
      'a reset link to another site only',
      () => resetMail([`https://evil.example.test/ghost/reset/${TOKEN}/`]),
      STAFF,
    ],
    [
      'two different reset links for this site',
      () => resetMail([RESET_LINK, `${SITE}/ghost/reset/ZZZZ/`]),
      STAFF,
    ],
    [
      'a sign-in subject whose body shows another code',
      () => {
        const m = codeMail(CODE);
        return { ...m, html: m.html!.replace(`>${CODE}<`, '>111222<') };
      },
      STAFF,
    ],
    ['a reset mail sent with a Cc', () => ({ ...resetMail(), cc: MEMBER }), STAFF],
  ])('refuses %s with a 5xx and does not reach the spool', async (_name, make, to) => {
    h = await startHelper();
    h.db.users.push(STAFF);
    const r = await h.send(CALLER, [to], await build({ ...make(), to }));
    expect(r.accepted).toBe(false);
    expect(r.code).toBeGreaterThanOrEqual(500);
    expect(r.code).toBeLessThan(600);
    expect(h.spool.records).toHaveLength(0);
  });

  it('refuses a second recipient with a 5xx', async () => {
    h = await startHelper();
    h.db.users.push(STAFF, MEMBER);
    const r = await h.send(CALLER, [STAFF, MEMBER], await build(resetMail()));
    expect(r.accepted).toBe(false);
    expect(r.code).toBeGreaterThanOrEqual(500);
    expect(h.spool.records).toHaveLength(0);
  });

  it('refuses a message that carries a Cc header', async () => {
    h = await startHelper();
    h.db.users.push(STAFF);
    const r = await h.send(CALLER, [STAFF], await build({ ...resetMail(), cc: MEMBER }));
    expect(r.accepted).toBe(false);
    expect(h.spool.records).toHaveLength(0);
  });

  it('refuses with a 4xx when the database cannot be read, and never passes', async () => {
    h = await startHelper();
    h.db.down = true;
    const r = await h.send(CALLER, [STAFF], await build(resetMail()));
    expect(r.accepted).toBe(false);
    expect(r.code).toBeGreaterThanOrEqual(400);
    expect(r.code).toBeLessThan(500);
    expect(h.spool.records).toHaveLength(0);
  });

  it('relays a spool 5xx as a 5xx, a spool 4xx as a 4xx, and a spool that is down as a 4xx', async () => {
    const raw = await build(resetMail());
    h = await startHelper({ spool: 'reject' });
    h.db.users.push(STAFF);
    let r = await h.send(CALLER, [STAFF], raw);
    expect(r.code).toBeGreaterThanOrEqual(500);
    await h.close();

    h = await startHelper({ spool: 'defer' });
    h.db.users.push(STAFF);
    r = await h.send(CALLER, [STAFF], raw);
    expect(r.code).toBeGreaterThanOrEqual(400);
    expect(r.code).toBeLessThan(500);
    await h.close();

    h = await startHelper({ spool: 'down' });
    h.db.users.push(STAFF);
    r = await h.send(CALLER, [STAFF], raw);
    expect(r.accepted).toBe(false);
    expect(r.code).toBeGreaterThanOrEqual(400);
    expect(r.code).toBeLessThan(500);
  });

  it('answers with a 4xx inside one time limit when the spool goes silent', async () => {
    h = await startHelper({ spool: 'hang', budgetMs: 300 });
    h.db.users.push(STAFF);
    const started = Date.now();
    const r = await h.send(CALLER, [STAFF], await build(resetMail()));
    expect(r.accepted).toBe(false);
    expect(r.code).toBeGreaterThanOrEqual(400);
    expect(r.code).toBeLessThan(500);
    expect(Date.now() - started).toBeLessThan(2500);
  });

  it('refuses a message over the size cap with a 5xx', async () => {
    h = await startHelper({ maxMessageBytes: 2000 });
    h.db.users.push(STAFF);
    const big = await build({ ...resetMail(), text: 'x'.repeat(8000) });
    const r = await h.send(CALLER, [STAFF], big);
    expect(r.accepted).toBe(false);
    expect(r.code).toBeGreaterThanOrEqual(500);
    expect(h.spool.records).toHaveLength(0);
  });
});

describe("after a key: every message goes to the customer's Mailgun, as it came, and nothing to the spool", () => {
  it("sends through Mailgun with the staff-domain sender, keeps the caller's name, and sets Reply-To", async () => {
    h = await startHelper({ mailgun: 'ok' });
    h.db.settings = { ...KEY };
    h.db.users.push(STAFF);
    const r = await h.send(
      CALLER,
      [STAFF],
      await build({ ...resetMail(), from: `"${CALLER_NAME}" <${CALLER}>` })
    );
    expect(r.accepted).toBe(true);
    expect(h.spool.records).toHaveLength(0);
    expect(h.mailgun.calls).toHaveLength(1);
    const call = h.mailgun.calls[0]!;
    expect(call.url).toBe('https://api.mailgun.net/v3/mg.example.test/messages');
    expect(call.form.from).toBe(`"${CALLER_NAME}" <noreply@mg.example.test>`);
    expect(call.form['h:Reply-To']).toBe(CALLER);
  });

  it('sends a member code and a staff notice through Mailgun too', async () => {
    h = await startHelper({ mailgun: 'ok' });
    h.db.settings = { ...KEY };
    await h.send(CALLER, [MEMBER], await build(memberCodeMail()));
    await h.send(CALLER, [STAFF], await build(staffNoticeMail()));
    expect(h.spool.records).toHaveLength(0);
    expect(h.mailgun.calls).toHaveLength(2);
  });

  it('keeps a Reply-To the message already has', async () => {
    h = await startHelper({ mailgun: 'ok' });
    h.db.settings = { ...KEY };
    await h.send(CALLER, [STAFF], await build({ ...resetMail(), replyTo: 'support@example.test' }));
    expect(h.mailgun.calls[0]!.form['h:Reply-To']).toBe('support@example.test');
  });

  it('answers 250 on Mailgun 200', async () => {
    h = await startHelper({ mailgun: 'ok' });
    h.db.settings = { ...KEY };
    expect((await h.send(CALLER, [STAFF], await build(resetMail())))!.accepted).toBe(true);
  });

  it('refuses a Mailgun 401 with a 5xx and a Mailgun 503 with a 4xx', async () => {
    const raw = await build(resetMail());
    h = await startHelper({ mailgun: 'unauthorized' });
    h.db.settings = { ...KEY };
    let r = await h.send(CALLER, [STAFF], raw);
    expect(r.code).toBeGreaterThanOrEqual(500);
    await h.close();

    h = await startHelper({ mailgun: 'down' });
    h.db.settings = { ...KEY };
    r = await h.send(CALLER, [STAFF], raw);
    expect(r.code).toBeGreaterThanOrEqual(400);
    expect(r.code).toBeLessThan(500);
  });

  it('answers a silent Mailgun with a 4xx inside the time limit', async () => {
    h = await startHelper({ mailgun: 'silence', budgetMs: 300 });
    h.db.settings = { ...KEY };
    const started = Date.now();
    const r = await h.send(CALLER, [STAFF], await build(resetMail()));
    expect(r.code).toBeGreaterThanOrEqual(400);
    expect(r.code).toBeLessThan(500);
    expect(Date.now() - started).toBeLessThan(2500);
  });

  it('refuses a Mailgun redirect with a 5xx and does not follow it', async () => {
    h = await startHelper({ mailgun: 'redirect' });
    h.db.settings = { ...KEY };
    const r = await h.send(CALLER, [STAFF], await build(resetMail()));
    expect(r.code).toBeGreaterThanOrEqual(500);
    expect(h.mailgun.calls).toHaveLength(1);
  });

  it('refuses a key with no domain, naming the setting, and never falls back to the spool', async () => {
    h = await startHelper({ mailgun: 'ok' });
    h.db.settings = { mailgun_api_key: 'key-TEST-ONLY' };
    h.db.users.push(STAFF);
    const r = await h.send(CALLER, [STAFF], await build(resetMail()));
    expect(r.code).toBeGreaterThanOrEqual(500);
    expect(r.response).toContain('mailgun_domain');
    expect(h.spool.records).toHaveLength(0);
    expect(h.mailgun.calls).toHaveLength(0);
  });

  it('refuses a domain with no key, naming the setting', async () => {
    h = await startHelper({ mailgun: 'ok' });
    h.db.settings = { mailgun_domain: 'mg.example.test' };
    h.db.users.push(STAFF);
    const r = await h.send(CALLER, [STAFF], await build(resetMail()));
    expect(r.code).toBeGreaterThanOrEqual(500);
    expect(r.response).toContain('mailgun_api_key');
    expect(h.spool.records).toHaveLength(0);
  });

  it('refuses a malformed domain setting, naming it', async () => {
    h = await startHelper({ mailgun: 'ok' });
    h.db.settings = { mailgun_api_key: 'key-TEST-ONLY', mailgun_domain: 'mg.example.test/../x' };
    const r = await h.send(CALLER, [STAFF], await build(resetMail()));
    expect(r.code).toBeGreaterThanOrEqual(500);
    expect(r.response).toContain('mailgun_domain');
    expect(h.mailgun.calls).toHaveLength(0);
  });

  it('refuses a base URL outside the two Mailgun hosts, naming it', async () => {
    h = await startHelper({ mailgun: 'ok' });
    h.db.settings = { ...KEY, mailgun_base_url: 'https://evil.example.test' };
    const r = await h.send(CALLER, [STAFF], await build(resetMail()));
    expect(r.code).toBeGreaterThanOrEqual(500);
    expect(r.response).toContain('mailgun_base_url');
    expect(h.mailgun.calls).toHaveLength(0);
  });

  it('goes back to the pre-key rules when the key is removed again, with nothing kept between sends', async () => {
    h = await startHelper({ mailgun: 'ok' });
    h.db.settings = { ...KEY };
    h.db.users.push(STAFF);
    await h.send(CALLER, [STAFF], await build(resetMail()));
    expect(h.mailgun.calls).toHaveLength(1);

    h.db.settings = {};
    const reset = await h.send(CALLER, [STAFF], await build(resetMail()));
    expect(reset.accepted).toBe(true);
    expect(h.spool.records).toHaveLength(1);
    const code = await h.send(CALLER, [MEMBER], await build(memberCodeMail()));
    expect(code.code).toBeGreaterThanOrEqual(500);
    expect(h.mailgun.calls).toHaveLength(1);
  });
});
