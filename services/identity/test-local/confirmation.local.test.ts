import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { validateConfig } from '../src/config.js';
import { desiredState } from '../src/desired.js';
import { managementClient } from '../src/management.js';
import { reconcile } from '../src/reconcile.js';
import { readSmtpPassword } from '../src/smtp.js';
import { confirmationCodeFrom } from './confirmationMail.js';
import { instanceUrl } from './signin.js';

const tokenFile = process.env['ZITADEL_TOKEN_FILE'] ?? '';
const stateDir = process.env['PROOF_STATE_DIR'] ?? '';
const smtpUser = process.env['PROOF_SMTP_USER'] ?? '';
const smtpPassword = process.env['PROOF_SMTP_PASSWORD'] ?? '';
const sinkLog = join(stateDir, 'sink.ndjson');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface SinkMessage {
  event: string;
  to?: string[];
  body?: string;
}

const messagesTo = (address: string): SinkMessage[] =>
  existsSync(sinkLog)
    ? readFileSync(sinkLog, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as SinkMessage)
        .filter((entry) => entry.event === 'message' && entry.to?.includes(address) === true)
    : [];

async function until<T>(what: string, limitMs: number, probe: () => T | undefined): Promise<T> {
  const deadline = Date.now() + limitMs;
  for (;;) {
    const found = probe();
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error(`gave up waiting for ${what}`);
    await sleep(250);
  }
}

async function adminApi(path: string, body: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(`${instanceUrl}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${readFileSync(tokenFile, 'utf8').trim()}`,
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${text.slice(0, 200)}`);
  return JSON.parse(text) as Record<string, unknown>;
}

// The sign-in service sends mail only once a provider is configured, and this
// file may run before the provider proof, so it configures the same one here.
// Reconciling twice is idempotent, so the two files agree.
const secretsDir = mkdtempSync(join(tmpdir(), 'confirm-smtp-'));
const passwordPath = join(secretsDir, 'smtp-password');
writeFileSync(passwordPath, `${smtpPassword}\n`);
chmodSync(passwordPath, 0o600);

const config = validateConfig({
  hostnames: {
    console: 'console.proof.test',
    portal: 'portal.proof.test',
    frontdoor: 'front.proof.test',
    identity: 'id.proof.test',
  },
  tenants: [],
  smtp: { host: 'localhost', port: 2525, tls: false, senderAddress: smtpUser, senderName: 'PROOF' },
});

const client = managementClient({
  baseUrl: instanceUrl,
  token: () => readFileSync(tokenFile, 'utf8').trim(),
  fetch: (target, init) => fetch(target, init),
});

beforeAll(async () => {
  expect(stateDir).not.toBe('');
  // The password proof rotates the sink's password and leaves it rotated, so
  // put back the one this run's provider is configured with before reconciling.
  writeFileSync(join(stateDir, 'sink-password'), smtpPassword);
  await reconcile(client, desiredState(config), {
    smtpPassword: readSmtpPassword(passwordPath),
  });
});

describe('a new log-in confirms its address from the mail the sign-in service sent', () => {
  it('the code in its confirmation mail verifies the address; nothing reaches a real address', async () => {
    // Zitadel takes a short while to pick up the provider reconciled above
    // (smtp.local.test.ts says the same), so a mail queued before it does can
    // still go out with the rotated password and be lost. Each attempt is a new
    // log-in with its own address; the assertions below do not change.
    let verified: { userId: string; code: string } | undefined;
    for (let attempt = 0; attempt < 4 && verified === undefined; attempt += 1) {
      const name = `confirm-${randomUUID().slice(0, 8)}`;
      const address = `${name}@recipient.test`;
      const created = await adminApi('/v2/users/human', {
        username: name,
        profile: { givenName: 'TEST', familyName: 'USER' },
        email: { email: address, sendCode: {} },
      });
      const userId = String(created['userId']);
      const code = await until('the confirmation mail with a code', 25000, () =>
        messagesTo(address)
          .map((entry) => confirmationCodeFrom(entry.body ?? ''))
          .find((found): found is string => found !== undefined)
      ).catch(() => undefined);
      if (code !== undefined) verified = { userId, code };
    }
    if (verified === undefined) throw new Error('no confirmation mail arrived in four log-ins');

    await adminApi(`/v2/users/${encodeURIComponent(verified.userId)}/email/verify`, {
      verificationCode: verified.code,
    });
  }, 120000);
});
