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
      { to: 'customer@example.org', subject: 'Two days left on your trial site' },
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

  it('logs counts only, never an address or an id', async () => {
    const d = deps([trial()]);
    await d.sweep();
    const text = d.logged.join('\n');
    expect(text).not.toContain('customer@example.org');
    expect(text).not.toContain('trial-1');
  });
});

describe('reminderMail', () => {
  it('uses the approved reminder words, with the site address and the end date', () => {
    const mail = reminderMail(trial());
    expect(mail.subject).toBe('Two days left on your trial site');
    expect(mail.text).toContain('Your trial site is yours for two more days. After that it is deleted.');
    expect(mail.text).toContain('Address: https://site.example.org');
    expect(mail.text).toContain('Yours until: Tuesday 12 January 2027');
    expect(mail.text).toContain('Your portal: https://portal.example.org');
    expect(mail.text).not.toContain('PLACEHOLDER');
  });

  it('uses the ALL_CAPS placeholder words for a trial already extended once', () => {
    const mail = reminderMail(trial({ extended: true }));
    expect(mail.subject).toBe('EXTENDED_REMINDER_SUBJECT_PLACEHOLDER');
    expect(mail.text).toContain('EXTENDED_REMINDER_BODY_PLACEHOLDER');
    expect(mail.text).toContain('https://site.example.org');
    expect(mail.text).toContain('2027-01-12');
    expect(mail.text).not.toContain('Two days left');
  });
});
