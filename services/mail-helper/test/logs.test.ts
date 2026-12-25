import { afterEach, describe, expect, it } from 'vitest';
import { startHelper, type Helper } from './harness.js';
import {
  CALLER,
  CALLER_NAME,
  MEMBER,
  STAFF,
  build,
  codeMail,
  memberCodeMail,
  resetMail,
  staffNoticeMail,
} from './fixtures.js';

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
  'Tom & Jerry',
  'Reset Password',
  'Caller Person',
  'other.example.test',
];

describe('logs carry a verdict, an error class and counts, never private data', () => {
  it('writes no secret, address, subject, code, key, domain or Mailgun answer to a log line', async () => {
    h = await startHelper({ mailgun: 'unauthorized' });
    h.db.users.push(STAFF);
    const send = async (m: Parameters<typeof build>[0], to: string) =>
      h!.send(CALLER, [to], await build({ ...m, from: `"${CALLER_NAME}" <${CALLER}>`, to }));

    await send(resetMail(), STAFF);
    await send(memberCodeMail(), MEMBER);
    await send(staffNoticeMail(), STAFF);
    await send(resetMail([`https://other.example.test/ghost/reset/ZZZ/`]), STAFF);
    h.db.settings = {
      mailgun_api_key: 'key-SECRET-LOGTEST',
      mailgun_domain: 'secret-domain.example.test',
    };
    await send(resetMail(), STAFF);
    await send(codeMail(), STAFF);
    h.db.down = true;
    await send(resetMail(), STAFF);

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
