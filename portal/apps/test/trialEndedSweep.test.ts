import { describe, expect, it } from 'vitest';
import { createTrialEndedSender } from '../src/lifecycle/endedMail.js';
import { sweepTrialEnded, type EndedTrial } from '../src/lifecycle/trialEndedSweep.js';
import { trialEndedEmail } from '../src/lifecycle/trialEmails.js';

const NOW = new Date('2026-12-20T12:00:00.000Z');
const PAST = new Date('2026-12-19T12:00:00.000Z');
const FUTURE = new Date('2026-12-25T12:00:00.000Z');

function trial(overrides: Partial<EndedTrial> = {}): EndedTrial {
  return {
    trialId: 'demo-1',
    endsAt: PAST,
    customerEmail: 'customer@example.com',
    movingToPlan: false,
    noEndDate: false,
    ...overrides,
  };
}

function harness(trials: readonly EndedTrial[], claimResult = true) {
  const sent: Array<{ to: string; subject: string; text: string }> = [];
  const claims: string[] = [];
  const releases: string[] = [];
  let failNextSend = false;
  return {
    sent,
    claims,
    releases,
    failNextSend: () => {
      failNextSend = true;
    },
    deps: {
      trials: async () => trials,
      now: () => NOW,
      claim: async (trialId: string, endsAt: Date) => {
        claims.push(`${trialId}@${endsAt.toISOString()}`);
        return claimResult;
      },
      release: async (trialId: string, endsAt: Date) => {
        releases.push(`${trialId}@${endsAt.toISOString()}`);
      },
      send: async (to: string, mail: { subject: string; text: string }) => {
        if (failNextSend) {
          failNextSend = false;
          throw new Error('smtp down');
        }
        sent.push({ to, subject: mail.subject, text: mail.text });
      },
      log: () => undefined,
    },
  };
}

describe('trial ended sweep', () => {
  it('sends the approved ended email once to a trial whose end has passed', async () => {
    const h = harness([trial()]);
    const summary = await sweepTrialEnded(h.deps);
    const approved = trialEndedEmail();
    expect(h.sent).toEqual([
      { to: 'customer@example.com', subject: approved.subject, text: approved.text },
    ]);
    expect(summary).toEqual({ sent: 1, skipped: 0, failed: 0 });
  });

  it('does not send for a trial whose end is still ahead', async () => {
    const h = harness([trial({ endsAt: FUTURE })]);
    await sweepTrialEnded(h.deps);
    expect(h.sent).toEqual([]);
    expect(h.claims).toEqual([]);
  });

  it('does not send when the claim already exists: at most once per trial', async () => {
    const h = harness([trial()], false);
    const summary = await sweepTrialEnded(h.deps);
    expect(h.sent).toEqual([]);
    expect(summary.skipped).toBe(1);
  });

  it('releases the claim after a failed send so the next pass retries', async () => {
    const h = harness([trial()]);
    h.failNextSend();
    const summary = await sweepTrialEnded(h.deps);
    expect(summary.failed).toBe(1);
    expect(h.releases).toEqual([`demo-1@${PAST.toISOString()}`]);
  });

  it('skips a trial with no customer address, no end date, or moving to a plan', async () => {
    const h = harness([
      trial({ trialId: 'a', customerEmail: null }),
      trial({ trialId: 'b', noEndDate: true }),
      trial({ trialId: 'c', movingToPlan: true }),
    ]);
    const summary = await sweepTrialEnded(h.deps);
    expect(h.sent).toEqual([]);
    expect(summary.skipped).toBe(3);
  });
});

describe('trial ended sender', () => {
  it('mails the ended email through the owner mailer to the customer only', async () => {
    const mailed: Array<{ to: string; subject: string }> = [];
    const send = createTrialEndedSender({
      mailer: {
        send: async (mail) => {
          mailed.push({ to: mail.to, subject: mail.subject });
        },
      },
    });
    await send('customer@example.com');
    expect(mailed).toEqual([
      { to: 'customer@example.com', subject: trialEndedEmail().subject },
    ]);
  });
});
