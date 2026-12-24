import { afterEach, describe, expect, it } from 'vitest';
import { startHelper, type Helper } from './harness.js';
import { CALLER, CALLER_NAME, KINDS, MEMBER, STAFF, mime } from './fixtures.js';

let h: Helper | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const SECRETS = [
  'key-SECRET-LOGTEST',
  'secret-domain.example.test',
  'SECRETBODY',
  'caller.private',
  'reader@example.test',
  'staff.one@',
  '482913',
  'Qk1x_9-abcD',
  'Reset Password',
  'Caller Person',
  'other.example.test',
];

describe('logs carry a verdict, an error class and counts, never private data', () => {
  it('writes no secret, address, subject, code, key, domain or Mailgun answer to a log line', async () => {
    h = await startHelper({ mailgun: 'unauthorized' });
    h.db.users.push(STAFF);
    const send = (part: Parameters<typeof mime>[0]['part'], to: string) =>
      h!.send(CALLER, [to], mime({ to, part, fromName: CALLER_NAME }));

    await send(KINDS.staffReset, STAFF);
    await send(KINDS.memberCode, MEMBER);
    await send(KINDS.staffNoticeSixDigits, STAFF);
    await send(KINDS.resetToOtherSite, STAFF);
    h.db.settings = {
      mailgun_api_key: 'key-SECRET-LOGTEST',
      mailgun_domain: 'secret-domain.example.test',
    };
    await send(KINDS.staffReset, STAFF);
    h.db.down = true;
    await send(KINDS.staffReset, STAFF);

    const everything = h.logs.join('\n');
    expect(h.logs.length).toBeGreaterThan(0);
    for (const secret of SECRETS) {
      expect(everything).not.toContain(secret);
    }
    for (const line of h.logs) {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      expect(Object.keys(parsed).every((k) => ['verdict', 'class', 'mode'].includes(k))).toBe(true);
      expect(['forwarded', 'sent', 'refused', 'deferred']).toContain(parsed.verdict);
    }
  });
});
