import { describe, expect, it } from 'vitest';
import { createTrialEndedSender, EndedNotAcceptedError } from '../src/lifecycle/endedMail.js';
import { sweepTrialEnded, type EndedTrial } from '../src/lifecycle/trialEndedSweep.js';
import { trialEndedEmail } from '../src/lifecycle/trialEmails.js';

const PAST = new Date('2026-12-19T12:00:00.000Z');
const FUTURE = new Date('2026-12-25T12:00:00.000Z');

function trial(overrides: Partial<EndedTrial> = {}): EndedTrial {
  return {
    trialId: 'demo-1',
    endsAt: PAST,
    customerEmail: 'customer@example.com',
    movingToPlan: false,
    noEndDate: false,
    termPassed: true,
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
    const h = harness([trial({ endsAt: FUTURE, termPassed: false })]);
    await sweepTrialEnded(h.deps);
    expect(h.sent).toEqual([]);
    expect(h.claims).toEqual([]);
  });

  it('does not send while the term runs to the end of its London day, though its end time has passed', async () => {
    // A LIVE trial ending at 10:00 today is still up until midnight: the reaper's rule says not passed.
    const h = harness([trial({ endsAt: PAST, termPassed: false })]);
    const summary = await sweepTrialEnded(h.deps);
    expect(h.sent).toEqual([]);
    expect(h.claims).toEqual([]);
    expect(summary).toEqual({ sent: 0, skipped: 1, failed: 0 });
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
  function senderWith(accepts: ((address: string) => boolean) | undefined) {
    const mailed: Array<{ to: string; subject: string }> = [];
    const held: string[] = [];
    const send = createTrialEndedSender({
      mailer: {
        send: async (mail) => {
          mailed.push({ to: mail.to, subject: mail.subject });
        },
      },
      sink: {
        put: (address) => {
          held.push(address);
          return address.endsWith('.invalid') ? 'stored' : 'not-stored';
        },
      },
      accepts,
      log: () => undefined,
    });
    return { send, mailed, held };
  }

  it('mails the ended email through the owner mailer to the customer only, when the arrival setting lists them', async () => {
    const { send, mailed } = senderWith((address) => address === 'customer@example.com');
    await send('customer@example.com');
    expect(mailed).toEqual([
      { to: 'customer@example.com', subject: trialEndedEmail().subject },
    ]);
  });

  it('refuses a real address the arrival setting does not list: nothing is mailed and the send throws', async () => {
    const { send, mailed } = senderWith(undefined);
    await expect(send('customer@example.com')).rejects.toThrow(EndedNotAcceptedError);
    expect(mailed).toEqual([]);
  });

  it('holds a reserved test address in the sink and never reaches SMTP', async () => {
    const { send, mailed, held } = senderWith(undefined);
    await send('trial-ended@test.invalid');
    expect(held).toEqual(['trial-ended@test.invalid']);
    expect(mailed).toEqual([]);
  });
});
