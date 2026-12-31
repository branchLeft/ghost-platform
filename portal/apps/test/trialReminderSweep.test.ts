import { describe, expect, it } from 'vitest';
import {
  REMINDER_LEAD_MS,
  isReminderDue,
  reminderMail,
  sweepTrialReminders,
  type ReminderTrial,
} from '../src/lifecycle/trialReminderSweep.js';

const NOW = new Date('2027-01-10T09:00:00Z');
const DAY = 24 * 60 * 60 * 1000;

function trial(overrides: Partial<ReminderTrial> = {}): ReminderTrial {
  return {
    trialId: 'trial-1',
    endsAt: new Date(NOW.getTime() + 2 * DAY),
    customerEmail: 'customer@example.org',
    askedToEnd: false,
    movingToPlan: false,
    noEndDate: false,
    extended: false,
    siteUrl: 'https://site.example.org',
    portalUrl: 'https://portal.example.org',
    totalDays: 14,
    ...overrides,
  };
}

function deps(trials: readonly ReminderTrial[]) {
  const sent: { to: string; subject: string }[] = [];
  const claimed = new Set<string>();
  const logged: string[] = [];
  let failNextSend = false;
  return {
    sent,
    claimed,
    logged,
    failNext: () => {
      failNextSend = true;
    },
    sweep: () =>
      sweepTrialReminders({
        trials: async () => trials,
        now: () => NOW,
        firstWordingOpen: true,
        claim: async (trialId, endsAt) => {
          const key = `${trialId}|${endsAt.toISOString()}`;
          if (claimed.has(key)) return false;
          claimed.add(key);
          return true;
        },
        release: async (trialId, endsAt) => {
          claimed.delete(`${trialId}|${endsAt.toISOString()}`);
        },
        send: async (to, mail) => {
          if (failNextSend) {
            failNextSend = false;
            throw new Error('smtp refused');
          }
          sent.push({ to, subject: mail.subject });
        },
        log: (line) => logged.push(line),
      }),
  };
}

describe('isReminderDue', () => {
  it('is due when the end is exactly two days away', () => {
    expect(isReminderDue(trial(), NOW)).toBe(true);
  });

  it('is not due when the end is more than two days away', () => {
    expect(
      isReminderDue(trial({ endsAt: new Date(NOW.getTime() + REMINDER_LEAD_MS + 1) }), NOW)
    ).toBe(false);
  });

  it('is not due once the end has passed', () => {
    expect(isReminderDue(trial({ endsAt: new Date(NOW.getTime() - 1) }), NOW)).toBe(false);
  });

  it('is never due without a customer address', () => {
    expect(isReminderDue(trial({ customerEmail: null }), NOW)).toBe(false);
  });

  it('is not due when the customer asked to end the trial', () => {
    expect(isReminderDue(trial({ askedToEnd: true }), NOW)).toBe(false);
  });

  it('is not due when the owner gave the trial no end date', () => {
    expect(isReminderDue(trial({ noEndDate: true }), NOW)).toBe(false);
  });

  it('is not due when the trial is moving to a plan', () => {
    expect(isReminderDue(trial({ movingToPlan: true }), NOW)).toBe(false);
  });
});

describe('sweepTrialReminders', () => {
  it('sends one reminder to the customer address of a due trial', async () => {
    const d = deps([trial()]);
    const summary = await d.sweep();
    expect(d.sent).toEqual([
      { to: 'customer@example.org', subject: 'Your trial is ending soon' },
    ]);
    expect(summary).toEqual({ sent: 1, skipped: 0, failed: 0 });
  });

  it('never sends a second reminder for the same end date', async () => {
    const d = deps([trial()]);
    await d.sweep();
    const second = await d.sweep();
    expect(d.sent).toHaveLength(1);
    expect(second.sent).toBe(0);
  });

  it('sends nothing to a trial that is not due', async () => {
    const d = deps([trial({ endsAt: new Date(NOW.getTime() + 5 * DAY) })]);
    const summary = await d.sweep();
    expect(d.sent).toHaveLength(0);
    expect(summary.skipped).toBe(1);
  });

  it('releases the claim after a failed send so the next sweep retries it', async () => {
    const d = deps([trial()]);
    d.failNext();
    const first = await d.sweep();
    expect(first).toEqual({ sent: 0, skipped: 0, failed: 1 });
    const second = await d.sweep();
    expect(second.sent).toBe(1);
    expect(d.sent).toHaveLength(1);
  });

  it('keeps going when releasing a failed claim also fails, and sends the next trial', async () => {
    const sent: string[] = [];
    let sends = 0;
    const summary = await sweepTrialReminders({
      trials: async () => [
        trial({ trialId: 'trial-1' }),
        trial({ trialId: 'trial-2', customerEmail: 'second@example.org' }),
      ],
      now: () => NOW,
      claim: async () => true,
      release: async () => {
        throw new Error('database unavailable');
      },
      send: async (to) => {
        sends += 1;
        if (sends === 1) throw new Error('smtp refused');
        sent.push(to);
      },
      log: () => undefined,
    });
    expect(sent).toEqual(['second@example.org']);
    expect(summary).toEqual({ sent: 1, skipped: 0, failed: 1 });
  });

  it('holds the first wording while it is not open, and does not claim it', async () => {
    const claims: string[] = [];
    const sent: string[] = [];
    const summary = await sweepTrialReminders({
      trials: async () => [trial({ trialId: 'first' }), trial({ trialId: 'ext', extended: true })],
      now: () => NOW,
      firstWordingOpen: false,
      claim: async (trialId) => {
        claims.push(trialId);
        return true;
      },
      release: async () => undefined,
      send: async (_to, mail) => {
        sent.push(mail.subject);
      },
      log: () => undefined,
    });
    expect(claims).toEqual(['ext']);
    expect(sent).toEqual(['Your extended trial is ending soon']);
    expect(summary).toEqual({ sent: 1, skipped: 1, failed: 0 });
  });

  it('logs counts only, never an address or an id', async () => {
    const d = deps([trial()]);
    await d.sweep();
    const text = d.logged.join('\n');
    expect(text).not.toContain('customer@example.org');
    expect(text).not.toContain('trial-1');
  });
});

describe('reminderMail', () => {
  it('uses the approved reminder words', () => {
    const mail = reminderMail(trial());
    expect(mail.subject).toBe('Your trial is ending soon');
    expect(mail.text).toBe(
      'Your PublicPress trial site is about to end. You can extend it once yourself from your trial page. To keep it after that, email us at contact@branchleft.co.uk.'
    );
  });

  it('uses the approved extended wording for a trial already extended once', () => {
    const mail = reminderMail(trial({ extended: true }));
    expect(mail.subject).toBe('Your extended trial is ending soon');
    expect(mail.text).toBe(
      'Your PublicPress trial site is about to end, and you have used your one extension. To keep it, email us at contact@branchleft.co.uk.'
    );
    expect(mail.text).not.toContain('PLACEHOLDER');
  });

  it('sends the first wording as plain text only, with no HTML part or pictures', () => {
    const mail = reminderMail(trial());
    expect(mail.subject).toBe('Your trial is ending soon');
    expect(mail.html).toBeUndefined();
    expect(mail.attachments).toBeUndefined();
  });

  it('sends the extended wording to the customer address for a due trial already extended', async () => {
    const sent: { to: string; subject: string; text: string }[] = [];
    await sweepTrialReminders({
      trials: async () => [trial({ extended: true })],
      now: () => NOW,
      firstWordingOpen: false,
      claim: async () => true,
      release: async () => undefined,
      send: async (to, mail) => {
        sent.push({ to, subject: mail.subject, text: mail.text });
      },
      log: () => undefined,
    });
    expect(sent).toEqual([
      {
        to: 'customer@example.org',
        subject: 'Your extended trial is ending soon',
        text: 'Your PublicPress trial site is about to end, and you have used your one extension. To keep it, email us at contact@branchleft.co.uk.',
      },
    ]);
  });
});
