import { describe, expect, it } from 'vitest';
import { createOwnerMailer, type OwnerMailerOptions } from '../src/lifecycle/ownerMailer.js';
import { SupportMailerError } from '../src/tenant/supportSmtpMailer.js';
import { SupportTicketError } from '../src/tenant/supportTicketError.js';
import { FAKE_RECIPIENT, FAKE_SENDER } from './supportHarness.js';
import {
  TEST_PASSWORD,
  harnessOptions,
  mailerOptions,
  newCertificate,
} from './supportSmtpScenarios.js';
import { startSmtpHarness } from './supportSmtpServer.js';

const cert = newCertificate();
const PASSPHRASE = 'plum-river-ladder-47';

const MAIL = {
  to: FAKE_RECIPIENT,
  subject: 'Demo HOSTNAME_LABEL: viewing passphrase',
  text: `Demo: HOSTNAME_LABEL\nViewing passphrase: ${PASSPHRASE}`,
};

function optionsFor(port: number, overrides: Partial<OwnerMailerOptions> = {}): OwnerMailerOptions {
  return { ...mailerOptions(port, cert), sender: FAKE_SENDER, ...overrides };
}

describe("the owner mailer sends over the support mailer's transport", () => {
  it('delivers one message after one login on an encrypted session, from the sender to the owner', async () => {
    const server = await startSmtpHarness(harnessOptions(cert));
    try {
      await createOwnerMailer(optionsFor(server.port)).send(MAIL);
    } finally {
      await server.close();
    }
    expect(server.auths()).toBe(1);
    expect(server.secureAuths()).toBe(1);
    expect(server.delivered).toHaveLength(1);
    const [message] = server.delivered;
    expect(message?.from).toBe(FAKE_SENDER);
    expect(message?.to).toEqual([FAKE_RECIPIENT]);
    const raw = message?.raw ?? '';
    expect(raw).toContain(`From: ${FAKE_SENDER}`);
    expect(raw).toContain(`To: ${FAKE_RECIPIENT}`);
    expect(raw).toContain('Subject: Demo HOSTNAME_LABEL: viewing passphrase');
    expect(raw).toContain(`Viewing passphrase: ${PASSPHRASE}`);
  });

  it('delivers over implicit TLS when the options say so', async () => {
    const server = await startSmtpHarness(harnessOptions(cert, { security: 'implicit' }));
    try {
      await createOwnerMailer(optionsFor(server.port, { security: 'IMPLICIT' })).send(MAIL);
    } finally {
      await server.close();
    }
    expect(server.delivered).toHaveLength(1);
    expect(server.secureAuths()).toBe(1);
  });

  it('never logs in in the clear: a server that offers no TLS gets no login and no mail', async () => {
    const server = await startSmtpHarness(harnessOptions(cert, { security: 'none' }));
    let caught: unknown;
    try {
      await createOwnerMailer(optionsFor(server.port)).send(MAIL);
    } catch (error) {
      caught = error;
    } finally {
      await server.close();
    }
    expect(caught).toBeInstanceOf(SupportMailerError);
    expect(server.auths()).toBe(0);
    expect(server.delivered).toHaveLength(0);
  });

  it('verifies the certificate: one it was not told to trust fails with a code', async () => {
    const server = await startSmtpHarness(harnessOptions(cert));
    let caught: unknown;
    try {
      await createOwnerMailer(optionsFor(server.port, { tlsOptions: undefined })).send(MAIL);
    } catch (error) {
      caught = error;
    } finally {
      await server.close();
    }
    expect(caught).toBeInstanceOf(SupportMailerError);
    expect((caught as SupportMailerError).code).toBe('TLS_FAILED');
    expect(server.auths()).toBe(0);
    expect(server.delivered).toHaveLength(0);
  });

  it('a refused login fails with a code whose message carries nothing of the mail', async () => {
    const server = await startSmtpHarness(harnessOptions(cert));
    let caught: unknown;
    try {
      await createOwnerMailer(optionsFor(server.port, { password: `${TEST_PASSWORD}-wrong` })).send(
        MAIL
      );
    } catch (error) {
      caught = error;
    } finally {
      await server.close();
    }
    expect(caught).toBeInstanceOf(SupportMailerError);
    expect((caught as SupportMailerError).code).toBe('AUTH_FAILED');
    const shown = `${(caught as Error).message} ${JSON.stringify(caught)}`;
    expect(shown).not.toContain(PASSPHRASE);
    expect(shown).not.toContain(FAKE_RECIPIENT);
    expect(shown).not.toContain(TEST_PASSWORD);
  });

  it.each([
    [
      'an address with a line break',
      { ...MAIL, to: `${FAKE_RECIPIENT}\r\nBcc: other@example.org` },
    ],
    ['a subject with a line break', { ...MAIL, subject: 'Demo\r\nBcc: other@example.org' }],
    ['an empty subject', { ...MAIL, subject: '' }],
    ['an address with a NUL', { ...MAIL, to: `${FAKE_RECIPIENT}\0` }],
  ])('refuses %s before it connects anywhere', async (_name, mail) => {
    const server = await startSmtpHarness(harnessOptions(cert));
    let caught: unknown;
    try {
      await createOwnerMailer(optionsFor(server.port)).send(mail);
    } catch (error) {
      caught = error;
    } finally {
      await server.close();
    }
    expect(caught).toBeInstanceOf(SupportTicketError);
    expect(server.connections()).toBe(0);
    expect(server.delivered).toHaveLength(0);
  });

  it('sends a message with no HTML and no pictures as plain text, as before', async () => {
    const server = await startSmtpHarness(harnessOptions(cert));
    try {
      await createOwnerMailer(optionsFor(server.port)).send(MAIL);
    } finally {
      await server.close();
    }
    const raw = server.delivered[0]?.raw ?? '';
    expect(raw).toContain('text/plain');
    expect(raw).not.toContain('text/html');
    expect(raw).not.toContain('multipart/');
    expect(raw).not.toMatch(/content-id:/i);
  });
});
