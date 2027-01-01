import { trialEndedEmail } from './trialEmails.js';

/** A trial the ended sweep reads. `customerEmail` is the address the customer gave for this trial. */
export interface EndedTrial {
  readonly trialId: string;
  readonly endsAt: Date;
  readonly customerEmail: string | null;
  /** The customer is moving to a plan: the trial is not ended for mail purposes. */
  readonly movingToPlan: boolean;
  /** The owner gave the trial no end date, so there is no ending to announce. */
  readonly noEndDate: boolean;
  /**
   * The term has passed by the reaper's own rule (the database's clock): a LIVE or EXTENDED term runs
   * to the end of its last day in Europe/London, so the mail and the site agree on the day it ends.
   */
  readonly termPassed: boolean;
}

export interface EndedSweepDeps {
  readonly trials: () => Promise<readonly EndedTrial[]>;
  /** Records the ended mail for this trial and end date. False when one is already recorded: at most once. */
  readonly claim: (trialId: string, endsAt: Date) => Promise<boolean>;
  /** Undoes a claim after a failed send, so the next pass retries it. */
  readonly release: (trialId: string, endsAt: Date) => Promise<void>;
  readonly send: (to: string, mail: { subject: string; text: string }) => Promise<void>;
  /** One line of JSON per event. Counts only: never an address or an id. */
  readonly log: (line: string) => void;
}

export interface EndedSweepSummary {
  readonly sent: number;
  readonly skipped: number;
  readonly failed: number;
}

function isEnded(trial: EndedTrial): boolean {
  if (trial.noEndDate || Number.isNaN(trial.endsAt.getTime())) return false;
  if (trial.customerEmail === null || trial.movingToPlan) return false;
  return trial.termPassed;
}

/**
 * One pass: each trial whose end has passed gets the ended mail once per end date.
 * A failed send is released and retried on the next pass.
 */
export async function sweepTrialEnded(deps: EndedSweepDeps): Promise<EndedSweepSummary> {
  let sent = 0;
  let skipped = 0;
  let failed = 0;
  for (const trial of await deps.trials()) {
    if (!isEnded(trial) || trial.customerEmail === null) {
      skipped += 1;
      continue;
    }
    const first = await deps.claim(trial.trialId, trial.endsAt);
    if (!first) {
      skipped += 1;
      continue;
    }
    try {
      const mail = trialEndedEmail();
      await deps.send(trial.customerEmail, { subject: mail.subject, text: mail.text });
      sent += 1;
    } catch {
      failed += 1;
      try {
        await deps.release(trial.trialId, trial.endsAt);
      } catch {
        deps.log(JSON.stringify({ event: 'trial_ended_release_failed' }));
      }
    }
  }
  deps.log(JSON.stringify({ event: 'trial_ended_sweep', sent, skipped, failed }));
  return { sent, skipped, failed };
}
