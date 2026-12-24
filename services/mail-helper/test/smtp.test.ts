import { afterEach, describe, expect, it } from 'vitest';
import { startHelper, type Helper } from './harness.js';
import { CALLER, CALLER_NAME, KINDS, MEMBER, STAFF, mime } from './fixtures.js';

const KEY = { mailgun_api_key: 'key-TEST-ONLY', mailgun_domain: 'mg.example.test' };
let h: Helper | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const raw = (
  part: Parameters<typeof mime>[0]['part'],
  to = STAFF,
  extra: Partial<Parameters<typeof mime>[0]> = {}
) => mime({ to, part, ...extra });

describe('before a key: the two staff kinds pass to the spool, everything else is refused', () => {
  it('passes a staff set-password mail: 250 only after the spool accepted it', async () => {
    h = await startHelper();
    h.db.users.push(STAFF);
    const r = await h.send(CALLER, [STAFF], raw(KINDS.staffReset));
    expect(r.accepted).toBe(true);
    expect(h.spool.records).toHaveLength(1);
    expect(h.spool.records[0]!.to).toEqual([STAFF]);
    expect(h.mailgun.calls).toHaveLength(0);
  });

  it('passes a staff device code', async () => {
    h = await startHelper();
    h.db.users.push(STAFF);
    const r = await h.send(CALLER, [STAFF], raw(KINDS.staffDeviceCode));
    expect(r.accepted).toBe(true);
    expect(h.spool.records).toHaveLength(1);
  });

  it.each([
    ['an invitation', KINDS.invitation, STAFF],
    ['a staff notice', KINDS.staffNotice, STAFF],
    ['a staff notice quoting six digits', KINDS.staffNoticeSixDigits, STAFF],
    ['a member sign-in code', KINDS.memberCode, MEMBER],
    ['a member sign-in link', KINDS.memberLink, MEMBER],
    ['a member with a staff-looking code', KINDS.deviceSubjectWithMembersLink, MEMBER],
    ['a reset link to another site', KINDS.resetToOtherSite, STAFF],
    ['an unknown shape', KINDS.unknownShape, STAFF],
  ])('refuses %s with a 5xx and does not reach the spool', async (_name, part, to) => {
    h = await startHelper();
    h.db.users.push(STAFF);
    const r = await h.send(CALLER, [to], raw(part, to));
    expect(r.accepted).toBe(false);
    expect(r.code).toBeGreaterThanOrEqual(500);
    expect(r.code).toBeLessThan(600);
    expect(h.spool.records).toHaveLength(0);
  });

  it('refuses a second recipient with a 5xx', async () => {
    h = await startHelper();
    h.db.users.push(STAFF, MEMBER);
    const r = await h.send(CALLER, [STAFF, MEMBER], raw(KINDS.staffReset));
    expect(r.accepted).toBe(false);
    expect(r.code).toBeGreaterThanOrEqual(500);
    expect(h.spool.records).toHaveLength(0);
  });

  it('refuses a message that carries a Cc header', async () => {
    h = await startHelper();
    h.db.users.push(STAFF);
    const r = await h.send(CALLER, [STAFF], raw(KINDS.staffReset, STAFF, { cc: MEMBER }));
    expect(r.accepted).toBe(false);
    expect(h.spool.records).toHaveLength(0);
  });

  it('matches an upper-case staff address in lower case and passes it on in lower case', async () => {
    h = await startHelper();
    h.db.users.push(STAFF);
    const r = await h.send(CALLER, [STAFF.toUpperCase()], raw(KINDS.staffReset));
    expect(r.accepted).toBe(true);
    expect(h.spool.records[0]!.to).toEqual([STAFF]);
  });

  it('refuses with a 4xx when the database cannot be read, and never passes', async () => {
    h = await startHelper();
    h.db.down = true;
    const r = await h.send(CALLER, [STAFF], raw(KINDS.staffReset));
    expect(r.accepted).toBe(false);
    expect(r.code).toBeGreaterThanOrEqual(400);
    expect(r.code).toBeLessThan(500);
    expect(h.spool.records).toHaveLength(0);
  });

  it('relays a spool 5xx as a 5xx, a spool 4xx as a 4xx, and a spool that is down as a 4xx', async () => {
    h = await startHelper({ spool: 'reject' });
    h.db.users.push(STAFF);
    let r = await h.send(CALLER, [STAFF], raw(KINDS.staffReset));
    expect(r.code).toBeGreaterThanOrEqual(500);
    await h.close();

    h = await startHelper({ spool: 'defer' });
    h.db.users.push(STAFF);
    r = await h.send(CALLER, [STAFF], raw(KINDS.staffReset));
    expect(r.code).toBeGreaterThanOrEqual(400);
    expect(r.code).toBeLessThan(500);
    await h.close();

    h = await startHelper({ spool: 'down' });
    h.db.users.push(STAFF);
    r = await h.send(CALLER, [STAFF], raw(KINDS.staffReset));
    expect(r.accepted).toBe(false);
    expect(r.code).toBeGreaterThanOrEqual(400);
    expect(r.code).toBeLessThan(500);
  });

  it('answers with a 4xx inside one time limit when the spool goes silent', async () => {
    h = await startHelper({ spool: 'hang', budgetMs: 300 });
    h.db.users.push(STAFF);
    const started = Date.now();
    const r = await h.send(CALLER, [STAFF], raw(KINDS.staffReset));
    expect(r.accepted).toBe(false);
    expect(r.code).toBeGreaterThanOrEqual(400);
    expect(r.code).toBeLessThan(500);
    expect(Date.now() - started).toBeLessThan(2500);
  });

  it('refuses a message over the size cap with a 5xx', async () => {
    h = await startHelper({ maxMessageBytes: 2000 });
    h.db.users.push(STAFF);
    const big = raw({
      subject: 'Reset Password',
      html: `<a href="https://site.test/ghost/reset/AAA/">x</a>${'x'.repeat(8000)}`,
    });
    const r = await h.send(CALLER, [STAFF], big);
    expect(r.accepted).toBe(false);
    expect(r.code).toBeGreaterThanOrEqual(500);
    expect(h.spool.records).toHaveLength(0);
  });
});

describe("after a key: every message goes to the customer's Mailgun and nothing to the spool", () => {
  it("sends through Mailgun with the staff-domain sender, keeps the caller's name, and sets Reply-To", async () => {
    h = await startHelper({ mailgun: 'ok' });
    h.db.settings = { ...KEY };
    h.db.users.push(STAFF);
    const r = await h.send(
      CALLER,
      [STAFF],
      raw(KINDS.staffReset, STAFF, { fromName: CALLER_NAME })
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
    await h.send(CALLER, [MEMBER], raw(KINDS.memberCode, MEMBER));
    await h.send(CALLER, [STAFF], raw(KINDS.staffNotice));
    expect(h.spool.records).toHaveLength(0);
    expect(h.mailgun.calls).toHaveLength(2);
  });

  it('keeps a Reply-To the message already has', async () => {
    h = await startHelper({ mailgun: 'ok' });
    h.db.settings = { ...KEY };
    await h.send(
      CALLER,
      [STAFF],
      raw(KINDS.staffReset, STAFF, { replyTo: 'support@example.test' })
    );
    expect(h.mailgun.calls[0]!.form['h:Reply-To']).toBe('support@example.test');
  });

  it('answers 250 on Mailgun 200', async () => {
    h = await startHelper({ mailgun: 'ok' });
    h.db.settings = { ...KEY };
    expect((await h.send(CALLER, [STAFF], raw(KINDS.staffReset))).accepted).toBe(true);
  });

  it('refuses a Mailgun 401 with a 5xx and a Mailgun 503 with a 4xx', async () => {
    h = await startHelper({ mailgun: 'unauthorized' });
    h.db.settings = { ...KEY };
    let r = await h.send(CALLER, [STAFF], raw(KINDS.staffReset));
    expect(r.code).toBeGreaterThanOrEqual(500);
    await h.close();

    h = await startHelper({ mailgun: 'down' });
    h.db.settings = { ...KEY };
    r = await h.send(CALLER, [STAFF], raw(KINDS.staffReset));
    expect(r.code).toBeGreaterThanOrEqual(400);
    expect(r.code).toBeLessThan(500);
  });

  it('answers a silent Mailgun with a 4xx inside the time limit', async () => {
    h = await startHelper({ mailgun: 'silence', budgetMs: 300 });
    h.db.settings = { ...KEY };
    const started = Date.now();
    const r = await h.send(CALLER, [STAFF], raw(KINDS.staffReset));
    expect(r.code).toBeGreaterThanOrEqual(400);
    expect(r.code).toBeLessThan(500);
    expect(Date.now() - started).toBeLessThan(2500);
  });

  it('refuses a Mailgun redirect with a 5xx and does not follow it', async () => {
    h = await startHelper({ mailgun: 'redirect' });
    h.db.settings = { ...KEY };
    const r = await h.send(CALLER, [STAFF], raw(KINDS.staffReset));
    expect(r.code).toBeGreaterThanOrEqual(500);
    expect(h.mailgun.calls).toHaveLength(1);
  });

  it('refuses a key with no domain, naming the setting, and never falls back to the spool', async () => {
    h = await startHelper({ mailgun: 'ok' });
    h.db.settings = { mailgun_api_key: 'key-TEST-ONLY' };
    h.db.users.push(STAFF);
    const r = await h.send(CALLER, [STAFF], raw(KINDS.staffReset));
    expect(r.code).toBeGreaterThanOrEqual(500);
    expect(r.response).toContain('mailgun_domain');
    expect(h.spool.records).toHaveLength(0);
    expect(h.mailgun.calls).toHaveLength(0);
  });

  it('refuses a domain with no key, naming the setting', async () => {
    h = await startHelper({ mailgun: 'ok' });
    h.db.settings = { mailgun_domain: 'mg.example.test' };
    h.db.users.push(STAFF);
    const r = await h.send(CALLER, [STAFF], raw(KINDS.staffReset));
    expect(r.code).toBeGreaterThanOrEqual(500);
    expect(r.response).toContain('mailgun_api_key');
    expect(h.spool.records).toHaveLength(0);
  });

  it('refuses a malformed domain setting, naming it', async () => {
    h = await startHelper({ mailgun: 'ok' });
    h.db.settings = { mailgun_api_key: 'key-TEST-ONLY', mailgun_domain: 'mg.example.test/../x' };
    const r = await h.send(CALLER, [STAFF], raw(KINDS.staffReset));
    expect(r.code).toBeGreaterThanOrEqual(500);
    expect(r.response).toContain('mailgun_domain');
    expect(h.mailgun.calls).toHaveLength(0);
  });

  it('refuses a base URL outside the two Mailgun hosts, naming it', async () => {
    h = await startHelper({ mailgun: 'ok' });
    h.db.settings = { ...KEY, mailgun_base_url: 'https://evil.example.test' };
    const r = await h.send(CALLER, [STAFF], raw(KINDS.staffReset));
    expect(r.code).toBeGreaterThanOrEqual(500);
    expect(r.response).toContain('mailgun_base_url');
    expect(h.mailgun.calls).toHaveLength(0);
  });

  it('goes back to the pre-key rules when the key is removed again, with nothing kept between sends', async () => {
    h = await startHelper({ mailgun: 'ok' });
    h.db.settings = { ...KEY };
    h.db.users.push(STAFF);
    await h.send(CALLER, [STAFF], raw(KINDS.staffReset));
    expect(h.mailgun.calls).toHaveLength(1);

    h.db.settings = {};
    const reset = await h.send(CALLER, [STAFF], raw(KINDS.staffReset));
    expect(reset.accepted).toBe(true);
    expect(h.spool.records).toHaveLength(1);
    const code = await h.send(CALLER, [MEMBER], raw(KINDS.memberCode, MEMBER));
    expect(code.code).toBeGreaterThanOrEqual(500);
    expect(h.mailgun.calls).toHaveLength(1);
  });
});
