import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { validateConfig } from '../src/config.js';
import type { InviteText, LoginTexts, MailType } from '../src/client.js';
import { desiredState } from '../src/desired.js';
import { MAIL_TEXTS } from '../src/loginWording.js';
import { managementClient } from '../src/management.js';
import type { FetchLike } from '../src/management.js';
import { reconcile } from '../src/reconcile.js';
import { ASSETS, FakeZitadel, HOSTNAMES, TWO_TENANTS } from './fakes.js';

const desired = () => desiredState(validateConfig({ hostnames: HOSTNAMES, tenants: TWO_TENANTS }));

/** Every approved word the reconciler sets, as a path and its word. A path is
 * `mail.<type>.<field>` for a mail, or `<screen>.<field>` for a log-in page. */
const APPROVED: { path: string; value: string }[] = JSON.parse(
  readFileSync(new URL('./loginWording.json', import.meta.url), 'utf8')
);

/** The word the service holds at a path, or undefined when it holds none. */
async function heldAt(fake: FakeZitadel, path: string): Promise<string | undefined> {
  const parts = path.split('.');
  if (parts[0] === 'mail') {
    const [, type, field] = parts as [string, MailType, keyof InviteText];
    return (await fake.getMessageText(type))[field];
  }
  const [screen, field] = parts as [string, string];
  const texts: LoginTexts = await fake.getLoginText();
  return texts[screen]?.[field];
}

describe('the log-in pages and mails carry the approved words', () => {
  it('holds every approved word after a run', async () => {
    const fake = new FakeZitadel();
    await reconcile(fake, desired(), {}, ASSETS);
    const missing: string[] = [];
    for (const { path, value } of APPROVED) {
      const held = await heldAt(fake, path);
      if (held !== value) missing.push(`${path}: held ${JSON.stringify(held)}`);
    }
    expect(missing).toEqual([]);
  });

  it('creates each text on the first run and changes nothing on the second', async () => {
    const fake = new FakeZitadel();
    const first = await reconcile(fake, desired(), {}, ASSETS);
    for (const name of [
      'invite_user',
      'passwordreset',
      'verifyemail',
      'password_change',
      'login',
    ]) {
      expect(first.actions, name).toContainEqual({ kind: 'text', name, status: 'created' });
    }
    const writes = fake.writes;
    const second = await reconcile(fake, desired(), {}, ASSETS);
    expect(fake.writes).toBe(writes);
    for (const name of [
      'invite_user',
      'passwordreset',
      'verifyemail',
      'password_change',
      'login',
    ]) {
      expect(second.actions, name).toContainEqual({ kind: 'text', name, status: 'unchanged' });
    }
  });

  it('sets the one-space footer on a mail whose footer has been changed', async () => {
    const fake = new FakeZitadel();
    fake.mailTexts.passwordreset = { ...fake.mailTexts.passwordreset, footerText: 'Changed' };
    await reconcile(fake, desired(), {}, ASSETS);
    expect((await fake.getMessageText('passwordreset')).footerText).toBe(
      MAIL_TEXTS.passwordreset.footerText
    );
  });
});

describe('every mail has a footer, so the service logs no missing translation', () => {
  it('gives each mail type a footer that is not empty', () => {
    for (const type of Object.keys(MAIL_TEXTS) as MailType[]) {
      const footer = MAIL_TEXTS[type].footerText;
      expect(footer, type).toBeDefined();
      expect(footer?.length ?? 0, type).toBeGreaterThan(0);
    }
  });
});

describe('the log-in texts over the management interface', () => {
  function harness(served: Record<string, unknown>) {
    const calls: { url: string; method: string; body: unknown }[] = [];
    const fetch: FetchLike = async (url, init) => {
      calls.push({
        url,
        method: init.method,
        body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      });
      return {
        ok: true,
        status: 200,
        json: async () => (init.method === 'GET' ? { customText: served } : { details: {} }),
      };
    };
    return {
      client: managementClient({ baseUrl: 'http://z.test', token: () => 'T', fetch }),
      calls,
    };
  }

  it('reads every screen but the service details, and writes them all back with the change', async () => {
    const { client, calls } = harness({
      details: { sequence: '1' },
      isDefault: false,
      loginText: { title: 'Old', description: 'Kept' },
      linkingUserPromptText: { title: 'Also kept' },
    });
    const texts = await client.getLoginText();
    expect(texts).toEqual({
      loginText: { title: 'Old', description: 'Kept' },
      linkingUserPromptText: { title: 'Also kept' },
    });
    await client.setLoginText({ ...texts, loginText: { ...texts.loginText, title: 'New' } });
    expect(calls[0]).toEqual({
      url: 'http://z.test/admin/v1/text/login/en',
      method: 'GET',
      body: undefined,
    });
    expect(calls[1]).toEqual({
      url: 'http://z.test/admin/v1/text/login/en',
      method: 'PUT',
      body: {
        language: 'en',
        loginText: { title: 'New', description: 'Kept' },
        linkingUserPromptText: { title: 'Also kept' },
      },
    });
  });
});
