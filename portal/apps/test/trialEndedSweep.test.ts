import { describe, expect, it } from 'vitest';
import { EndedNotAcceptedError, createTrialEndedSender } from '../src/lifecycle/endedMail.js';
import { sweepTrialEnded, type EndedTrial } from '../src/lifecycle/trialEndedSweep.js';
import { trialEndedEmail } from '../src/lifecycle/trialEmails.js';

const PAST = new Date('2026-12-19T12:00:00.000Z');
const FUTURE = new Date('2026-12-25T12:00:00.000Z');

function trial(overrides: Partial<EndedTrial> = {}): EndedTrial {
  return {
    trialId: 'demo-1',
    endsAt: PAST,
    termPassed: true,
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

  it('does not send for a trial whose term has not passed by the database clock', async () => {
    const h = harness([trial({ endsAt: FUTURE, termPassed: false })]);
    await sweepTrialEnded(h.deps);
    expect(h.sent).toEqual([]);
    expect(h.claims).toEqual([]);
  });

  it('does not send for a LIVE trial whose lease ended earlier today: its term runs to the London day end', async () => {
    const h = harness([trial({ endsAt: PAST, termPassed: false })]);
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
  const MAIL_TO = 'customer@example.com';

  function senderHarness(accepts: ((address: string) => boolean) | undefined) {
    const held: string[] = [];
    const mailed: Array<{ to: string; subject: string }> = [];
    const send = createTrialEndedSender({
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
          mailed.push({ to: mail.to, subject: mail.subject });
        },
      },
      accepts,
      log: () => undefined,
    });
    return { send, held, mailed };
  }

  it('mails the ended email through the owner mailer to the customer only, when listed', async () => {
    const h = senderHarness((address) => address === MAIL_TO);
    await h.send(MAIL_TO);
    expect(h.mailed).toEqual([{ to: MAIL_TO, subject: trialEndedEmail().subject }]);
    expect(h.held).toEqual([]);
  });

  it('sends nothing to a real address when the arrival setting means nobody', async () => {
    const h = senderHarness(undefined);
    await expect(h.send(MAIL_TO)).rejects.toBeInstanceOf(EndedNotAcceptedError);
    expect(h.mailed).toEqual([]);
    expect(h.held).toEqual([]);
  });

  it('sends nothing to a real address the arrival setting does not list', async () => {
    const h = senderHarness((address) => address === 'someone@example.org');
    await expect(h.send(MAIL_TO)).rejects.toBeInstanceOf(EndedNotAcceptedError);
    expect(h.mailed).toEqual([]);
  });

  it('holds a reserved .invalid address in the sink and never mails it, even when listed', async () => {
    const h = senderHarness(() => true);
    await h.send('tester@example.invalid');
    expect(h.held).toEqual(['tester@example.invalid']);
    expect(h.mailed).toEqual([]);
  });
});
