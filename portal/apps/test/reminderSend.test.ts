import { describe, expect, it } from 'vitest';
import { ReminderNotAcceptedError, createReminderSend } from '../src/lifecycle/reminderSend.js';

const MAIL = { subject: 'Your trial is ending soon', text: 'Body.' };

function harness(accepts: ((address: string) => boolean) | undefined) {
  const held: string[] = [];
  const mailed: string[] = [];
  const send = createReminderSend({
    // Like the test mail sink: it holds reserved .invalid addresses and refuses the rest.
    sink: {
      put: (address) => {
        if (!address.endsWith('.invalid')) return 'not-reserved';
        held.push(address);
        return 'stored';
      },
    },
    mailer: {
      send: async (mail) => {
        mailed.push(mail.to);
      },
    },
    accepts,
    log: () => undefined,
  });
  return { send, held, mailed };
}

describe('createReminderSend', () => {
  it('holds a reserved .invalid address in the sink and never mails it, even when listed', async () => {
    const h = harness(() => true);
    await h.send('tester@example.invalid', MAIL);
    expect(h.held).toEqual(['tester@example.invalid']);
    expect(h.mailed).toEqual([]);
  });

  it('sends nothing to a real address when the setting means nobody', async () => {
    const h = harness(undefined);
    await expect(h.send('customer@example.org', MAIL)).rejects.toBeInstanceOf(
      ReminderNotAcceptedError
    );
    expect(h.mailed).toEqual([]);
    expect(h.held).toEqual([]);
  });

  it('sends nothing to a real address the setting does not list', async () => {
    const h = harness((address) => address === 'someone@example.org');
    await expect(h.send('customer@example.org', MAIL)).rejects.toBeInstanceOf(
      ReminderNotAcceptedError
    );
    expect(h.mailed).toEqual([]);
  });

  it('mails a real address the setting lists, by SMTP', async () => {
    const h = harness((address) => address === 'customer@example.org');
    await h.send('Customer@example.org', MAIL);
    expect(h.mailed).toEqual(['Customer@example.org']);
    expect(h.held).toEqual([]);
  });
});
