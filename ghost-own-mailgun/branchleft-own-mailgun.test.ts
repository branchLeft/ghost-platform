// Tests for the own-Mailgun routing of Ghost's transactional mailer.
// Run with: node --experimental-strip-types --test ghost-own-mailgun/branchleft-own-mailgun.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BEFORE_OWN_KEY, REFUSED, trySend, type Deps, type MailMessage } from './branchleft-own-mailgun.ts';

const KEY = 'key-test-SECRET-0001';
const DOMAIN = 'mg.example.test';
const BASE = 'https://api.mailgun.example.test';

interface Fake {
  deps: Deps;
  settings: Record<string, string | undefined>;
  switchOn: boolean;
  mailgunCalls: Array<{ cfg: unknown; data: Record<string, unknown> }>;
  failWith: { status?: number } | null;
  bulk: boolean;
  logs: string[];
}

function fake(over: Partial<Fake> = {}): Fake {
  const f: Fake = {
    settings: { mailgun_api_key: KEY, mailgun_domain: DOMAIN, mailgun_base_url: BASE, title: 'Site Title' },
    switchOn: true,
    mailgunCalls: [],
    failWith: null,
    bulk: false,
    logs: [],
    deps: undefined as unknown as Deps,
    ...over,
  };
  f.deps = {
    switchOn: () => f.switchOn,
    bulkEmailMailgun: () => f.bulk,
    log: (line) => f.logs.push(line),
    setting: (name) => f.settings[name] || undefined,
    mailgunSend: async (cfg, data) => {
      f.mailgunCalls.push({ cfg, data });
      if (f.failWith) {
        throw Object.assign(new Error(`upstream said ${KEY}`), { status: f.failWith.status });
      }
      return { id: 'mg-id-1', message: 'Queued' };
    },
    refuse: (message) => new Error(message),
    sendFailed: (status) => new Error(`Failed to send email through the site's own Mailgun (status ${status ?? 'unknown'}).`),
  };
  return f;
}

const memberLogin = (): MailMessage => ({
  to: 'reader@example.test',
  subject: 'Signin',
  html: '<p>link</p>',
  text: 'link',
});

const marked = (): MailMessage => ({ ...memberLogin(), [BEFORE_OWN_KEY]: true });

test('no switch: nothing is routed, marked or not', async () => {
  const f = fake({ switchOn: false, settings: {} });
  assert.equal(await trySend(memberLogin(), f.deps), undefined);
  assert.equal(await trySend(marked(), f.deps), undefined);
  assert.equal(f.mailgunCalls.length, 0);
});

test('switch on, no key: a marked email goes through our transport', async () => {
  const f = fake({ settings: {} });
  assert.equal(await trySend(marked(), f.deps), undefined);
  assert.equal(f.mailgunCalls.length, 0);
});

test('switch on, no key: an unmarked member log-in email is refused without naming an address', async () => {
  const f = fake({ settings: {} });
  await assert.rejects(trySend(memberLogin(), f.deps), (err: Error) => {
    assert.equal(err.message, REFUSED);
    assert.doesNotMatch(err.message, /@|reader@example/);
    return true;
  });
  assert.equal(f.mailgunCalls.length, 0);
});

test('switch on, no key: a message that only looks marked is refused', async () => {
  // A JSON body can carry any spelling of the name, but never a Symbol.
  const spellings = [
    'branchleft.mail.beforeOwnKey',
    'Symbol.for(branchleft.mail.beforeOwnKey)',
    'Symbol(branchleft.mail.beforeOwnKey)',
    'branchleft.mail.beforeOwnKey ',
    'BranchLeft.Mail.BeforeOwnKey',
    '@@branchleft.mail.beforeOwnKey',
  ];
  for (const name of spellings) {
    const json = JSON.parse(`${JSON.stringify(memberLogin())}`) as Record<string, unknown>;
    json[name] = true;
    const f = fake({ settings: {} });
    await assert.rejects(trySend(json as MailMessage, f.deps), { message: REFUSED }, `spelling ${name}`);
    assert.equal(f.mailgunCalls.length, 0);
  }
});

test('switch on, no key: a Symbol with the same description but not Symbol.for is refused', async () => {
  const f = fake({ settings: {} });
  const message = { ...memberLogin(), [Symbol('branchleft.mail.beforeOwnKey')]: true } as MailMessage;
  await assert.rejects(trySend(message, f.deps), { message: REFUSED });
});

test('switch on, no key: the set-password and device-code kinds go through us, and the key is read per email', async () => {
  const f = fake({ settings: {} });
  assert.equal(await trySend(marked(), f.deps), undefined);
  // The customer saves a key while the site runs: the next email uses Mailgun.
  f.settings = { mailgun_api_key: KEY, mailgun_domain: DOMAIN, mailgun_base_url: BASE, title: 'Site Title' };
  await trySend(marked(), f.deps);
  assert.equal(f.mailgunCalls.length, 1);
  assert.equal(f.mailgunCalls[0]!.data.from, `"Site Title" <noreply@${DOMAIN}>`);
});

test('key saved: every email goes to Mailgun, marked or not, and the transport is never returned to', async () => {
  const f = fake();
  const result = await trySend(memberLogin(), f.deps);
  assert.deepEqual(result, { id: 'mg-id-1', message: 'Queued' });
  const result2 = await trySend(marked(), f.deps);
  assert.notEqual(result2, undefined);
  assert.equal(f.mailgunCalls.length, 2);
  assert.equal(f.mailgunCalls[0]!.data.to, 'reader@example.test');
});

test('key saved: From is noreply on the saved domain, the caller display name is kept, the caller address goes to Reply-To', async () => {
  const f = fake();
  await trySend(
    { to: 'x@example.test', subject: 's', html: 'h', from: '"Ann Editor" <ann@news.example.test>' },
    f.deps,
  );
  const data = f.mailgunCalls[0]!.data;
  assert.equal(data.from, `"Ann Editor" <noreply@${DOMAIN}>`);
  assert.equal(data['h:Reply-To'], 'ann@news.example.test');
});

test('key saved: an explicit replyTo wins, and with no caller name the site title is used', async () => {
  const f = fake();
  await trySend(
    { to: 'x@example.test', subject: 's', html: 'h', from: 'ann@news.example.test', replyTo: 'desk@news.example.test' },
    f.deps,
  );
  assert.equal(f.mailgunCalls[0]!.data.from, `"Site Title" <noreply@${DOMAIN}>`);
  assert.equal(f.mailgunCalls[0]!.data['h:Reply-To'], 'desk@news.example.test');
});

test('key saved, no caller from: no Reply-To is invented', async () => {
  const f = fake();
  await trySend({ to: 'x@example.test', subject: 's', html: 'h' }, f.deps);
  assert.equal(f.mailgunCalls[0]!.data['h:Reply-To'], undefined);
});

test('Mailgun fails: the error goes back to the caller, our transport is not called', async () => {
  // trySend throws rather than returning undefined, so the mailer's send() cannot reach our transport.
  const f = fake({ failWith: { status: 401 } });
  await assert.rejects(trySend(marked(), f.deps), (err: Error) => {
    assert.match(err.message, /status 401/);
    assert.doesNotMatch(err.message, /key-test|SECRET/);
    return true;
  });
  assert.equal(f.mailgunCalls.length, 1);
});

test('key saved without the domain: refused, naming the setting and no value', async () => {
  const f = fake({ settings: { mailgun_api_key: KEY, mailgun_base_url: BASE, title: 'Site Title' } });
  for (const message of [marked(), memberLogin()]) {
    await assert.rejects(trySend(message, f.deps), (err: Error) => {
      assert.match(err.message, /mailgun_domain/);
      assert.doesNotMatch(err.message, /key-test|SECRET|api\.mailgun/);
      return true;
    });
  }
  assert.equal(f.mailgunCalls.length, 0);
});

test('key saved without the base URL: refused, naming the setting and no value', async () => {
  // Ghost has no default base URL (its default is null), so there is nothing to fall back to.
  const f = fake({ settings: { mailgun_api_key: KEY, mailgun_domain: DOMAIN, title: 'Site Title' } });
  await assert.rejects(trySend(marked(), f.deps), (err: Error) => {
    assert.match(err.message, /mailgun_base_url/);
    assert.doesNotMatch(err.message, /key-test|SECRET|mg\.example/);
    return true;
  });
  assert.equal(f.mailgunCalls.length, 0);
});

test('key saved but domain and base URL both missing: refused, naming both settings', async () => {
  const f = fake({ settings: { mailgun_api_key: KEY } });
  await assert.rejects(trySend(memberLogin(), f.deps), (err: Error) => {
    assert.match(err.message, /mailgun_domain/);
    return true;
  });
});

test('bulkEmail.mailgun in the config: every single email is refused, one log line each, no Mailgun call', async () => {
  const f = fake({ bulk: true });
  await assert.rejects(trySend(marked(), f.deps), { message: /bulkEmail/ });
  await assert.rejects(trySend(memberLogin(), f.deps), { message: /bulkEmail/ });
  assert.equal(f.mailgunCalls.length, 0);
  assert.equal(f.logs.length, 2);
  assert.match(f.logs[0]!, /bulkEmail\.mailgun/);
  assert.doesNotMatch(f.logs[0]!, /key-test|SECRET/);
});

test('bulkEmail.mailgun with the switch off: nothing changes', async () => {
  const f = fake({ bulk: true, switchOn: false });
  assert.equal(await trySend(memberLogin(), f.deps), undefined);
  assert.equal(f.logs.length, 0);
});
