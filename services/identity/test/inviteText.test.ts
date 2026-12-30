import { afterAll, describe, expect, it } from 'vitest';
import { validateConfig } from '../src/config.js';
import { desiredState } from '../src/desired.js';
import * as committedReconcile from '../src/reconcile.js';
import { reconcile } from '../src/reconcile.js';
import { managementClient } from '../src/management.js';
import type { FetchLike } from '../src/management.js';
import { ASSETS, FakeZitadel, HOSTNAMES, TWO_TENANTS } from './fakes.js';
import { removeSabotageCopies, withCuts } from './sabotage.js';

afterAll(removeSabotageCopies);

const desired = () => desiredState(validateConfig({ hostnames: HOSTNAMES, tenants: TWO_TENANTS }));

describe('the invitation mail has a footer, so Zitadel logs no missing translation', () => {
  it('is given a blank footer when it has none, keeping the rest of the text', async () => {
    const fake = new FakeZitadel();
    const before = { ...fake.inviteText };
    const result = await reconcile(fake, desired(), {}, ASSETS);
    expect(fake.inviteText.footerText.trim()).toBe('');
    expect(fake.inviteText.footerText).not.toBe('');
    expect({ ...fake.inviteText, footerText: '' }).toEqual({ ...before, footerText: '' });
    expect(result.actions).toContainEqual({ kind: 'text', name: 'invite_user', status: 'created' });
  });

  it('is left alone on a second run', async () => {
    const fake = new FakeZitadel();
    await reconcile(fake, desired(), {}, ASSETS);
    const writes = fake.writes;
    const second = await reconcile(fake, desired(), {}, ASSETS);
    expect(fake.writes).toBe(writes);
    expect(second.actions).toContainEqual({
      kind: 'text',
      name: 'invite_user',
      status: 'unchanged',
    });
  });

  it('is never written over when someone has set a footer', async () => {
    const fake = new FakeZitadel();
    fake.inviteText = { ...fake.inviteText, footerText: 'Their words' };
    await reconcile(fake, desired(), {}, ASSETS);
    expect(fake.inviteText.footerText).toBe('Their words');
  });
});

describe('the invitation text over the management interface', () => {
  const body = {
    title: 'T',
    preHeader: 'P',
    subject: 'S',
    greeting: 'G',
    text: 'X',
    buttonText: 'B',
  };

  function harness() {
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
        json: async () => (init.method === 'GET' ? { customText: body } : { details: {} }),
      };
    };
    return {
      client: managementClient({ baseUrl: 'http://z.test', token: () => 'T', fetch }),
      calls,
    };
  }

  it('reads the english text with a GET that carries no body, and puts it back with a footer', async () => {
    const { client, calls } = harness();
    const text = await client.getInviteText();
    expect(text).toEqual({ ...body, footerText: '' });
    await client.setInviteText({ ...text, footerText: ' ' });
    expect(calls[0]).toEqual({
      url: 'http://z.test/admin/v1/text/message/invite_user/en',
      method: 'GET',
      body: undefined,
    });
    expect(calls[1]).toEqual({
      url: 'http://z.test/admin/v1/text/message/invite_user/en',
      method: 'PUT',
      body: { ...body, footerText: ' ' },
    });
  });
});

describe('sabotage: the footer', () => {
  it('without the step, the invitation text keeps its missing footer', async () => {
    const module = await withCuts<typeof committedReconcile>(
      [
        {
          file: 'reconcile.ts',
          from: 'record(await ensureInviteFooter(client));',
          to: '',
        },
      ],
      'reconcile.ts'
    );
    const fake = new FakeZitadel();
    await module.reconcile(fake, desired(), {}, ASSETS);
    expect(fake.inviteText.footerText).toBe('');
  });

  it('without looking first, a footer someone set is written over', async () => {
    const module = await withCuts<typeof committedReconcile>(
      [
        {
          file: 'reconcile.ts',
          from: "if (current.footerText !== '') return { kind: 'text', name, status: 'unchanged' };",
          to: '',
        },
      ],
      'reconcile.ts'
    );
    const fake = new FakeZitadel();
    fake.inviteText = { ...fake.inviteText, footerText: 'Their words' };
    await module.reconcile(fake, desired(), {}, ASSETS);
    expect(fake.inviteText.footerText).not.toBe('Their words');
  });
});
