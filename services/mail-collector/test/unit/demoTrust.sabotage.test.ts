/**
 * Source-mutation sabotage for the trial mail trust rule: each guard is removed
 * from a throwaway copy of the committed source (RED: the message is admitted),
 * and the real module refuses the same message (GREEN).
 */
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createDemoCeilings } from '../../src/demoCeilings.js';
import * as real from '../../src/demoContainment.js';
import type { DrainTarget } from '../../src/descriptorTargets.js';

const source = new URL('../../src/demoContainment.ts', import.meta.url);

async function sabotaged(from: string, to: string): Promise<typeof real> {
  const original = readFileSync(source, 'utf8');
  if (!original.includes(from)) throw new Error('the sabotage would change nothing');
  const copy = new URL(
    `../../src/demoContainment.sabotaged-${process.pid}-${Math.random().toString(36).slice(2)}.ts`,
    import.meta.url
  );
  writeFileSync(copy, original.replace(from, to));
  try {
    return (await import(/* @vite-ignore */ copy.pathname)) as typeof real;
  } finally {
    rmSync(copy, { force: true });
  }
}

const target = (mailTrust: 'trusted' | 'untrusted'): DrainTarget => ({
  id: 'slot-a',
  baseUrl: 'http://127.0.0.1:1',
  route: 'mx1',
  demo: true,
  sendingDomain: 'demo.example',
  senderLocalPart: 'slot-one',
  ownerEmail: 'prospect@example.com',
  mailTrust,
});

const admit = (
  module: typeof real,
  mailTrust: 'trusted' | 'untrusted',
  message: { smtp?: boolean; to: string }
) =>
  module
    .createDemoContainment({
      recipients: module.descriptorOwnerRecipients,
      ceilings: createDemoCeilings({
        estateCeiling: { transactional: 10, bulk: 10 },
        defaultSlotCeiling: { transactional: 10, bulk: 10 },
        windowMs: 60_000,
      }),
      trustedCeiling: 10,
    })
    .admit(target(mailTrust), { id: 'm1', emailId: null, ...message });

describe('sabotage: the trial mail trust rule', () => {
  it.each([
    [
      'trust ignored: an untrusted trial mails a stranger',
      "target.mailTrust === 'trusted' && ",
      '',
      'untrusted' as const,
      { smtp: true, to: 'invitee@example.org' },
    ],
    [
      'SMTP mark ignored: a test send reaches a stranger',
      ' && message.smtp === true',
      '',
      'trusted' as const,
      { to: 'invitee@example.org' },
    ],
    [
      'one-address check removed: a list is admitted',
      '? normalizeRecipient(message.to) === null',
      '? false',
      'trusted' as const,
      { smtp: true, to: 'a@example.org, b@example.org' },
    ],
  ])('%s', async (_label, from, to, mailTrust, message) => {
    expect(admit(await sabotaged(from, to), mailTrust, message)).toMatchObject({ ok: true });
    expect(admit(real, mailTrust, message)).toMatchObject({ ok: false });
  });
});
