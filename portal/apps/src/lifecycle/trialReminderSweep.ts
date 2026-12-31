import { trialReminderEmail } from './trialEmails.js';

/** The reminder goes two days before a trial site is deleted. */
export const REMINDER_LEAD_MS = 2 * 24 * 60 * 60 * 1000;

/** A trial the reminder sweep reads. `customerEmail` is the address the customer gave for this trial. */
export interface ReminderTrial {
  readonly trialId: string;
  readonly endsAt: Date;
  readonly customerEmail: string | null;
  readonly askedToEnd: boolean;
  readonly movingToPlan: boolean;
  /** The owner gave the trial no end date, so there is no ending to remind of. */
  readonly noEndDate: boolean;
  /** The customer has already extended this trial once. Its reminder takes the second wording. */
  readonly extended: boolean;
  readonly siteUrl: string;
  readonly portalUrl: string;
  readonly totalDays: number;
}

/** The mail sent. Its words are the owner-approved reminder words. */
export interface ReminderMail {
  readonly subject: string;
  readonly text: string;
}

/** Due when the trial has an end date, is not ended or stopped by its customer, is not moving to a plan, has an address, and ends within the lead. */
export function isReminderDue(trial: ReminderTrial, now: Date): boolean {
  if (trial.noEndDate || Number.isNaN(trial.endsAt.getTime())) return false;
  if (trial.customerEmail === null || trial.askedToEnd || trial.movingToPlan) return false;
  const left = trial.endsAt.getTime() - now.getTime();
  return left > 0 && left <= REMINDER_LEAD_MS;
}

/** The owner-approved words for a trial already extended once. */
export const EXTENDED_REMINDER_SUBJECT = 'Your extended trial is ending soon';
export const EXTENDED_REMINDER_BODY =
  'Your PublicPress trial site is about to end, and you have used your one extension. To keep it, email us at contact@branchleft.co.uk.';

function extendedReminderMail(): ReminderMail {
  return { subject: EXTENDED_REMINDER_SUBJECT, text: EXTENDED_REMINDER_BODY };
}

/** The approved reminder words: the first wording, or the extended wording for a trial already extended once. */
export function reminderMail(trial: ReminderTrial): ReminderMail {
  if (trial.extended) return extendedReminderMail();
  const mail = trialReminderEmail({
    siteUrl: trial.siteUrl,
    endsAt: trial.endsAt,
    portalUrl: trial.portalUrl,
    totalDays: trial.totalDays,
  });
  // Plain text only: the approved card holds the subject and body, not the HTML part's extra words.
  return { subject: mail.subject, text: mail.text };
}

export interface ReminderSweepDeps {
  readonly trials: () => Promise<readonly ReminderTrial[]>;
  readonly now: () => Date;
  /** Records one reminder for this trial and end date. False when one is already recorded: at most once. */
  readonly claim: (trialId: string, endsAt: Date) => Promise<boolean>;
  /** Undoes a claim after a failed send, so the next sweep retries it. */
  readonly release: (trialId: string, endsAt: Date) => Promise<void>;
  /**
   * Whether the first wording may be sent. False holds every trial that is not yet extended:
   * the approved card says it goes only once self-serve extension works. Extended trials are not held.
   */
  readonly firstWordingOpen: boolean;
  readonly send: (to: string, mail: ReminderMail) => Promise<void>;
  /** One line of JSON per event. Counts only: never an address or an id. */
  readonly log: (line: string) => void;
}

export interface ReminderSweepSummary {
  readonly sent: number;
  readonly skipped: number;
  readonly failed: number;
}

/** One pass: each due trial gets at most one reminder per end date. A failed send is released and retried next pass. */
export async function sweepTrialReminders(deps: ReminderSweepDeps): Promise<ReminderSweepSummary> {
  const now = deps.now();
  let sent = 0;
  let skipped = 0;
  let failed = 0;
  for (const trial of await deps.trials()) {
    if (!isReminderDue(trial, now) || trial.customerEmail === null) {
      skipped += 1;
      continue;
    }
    if (!trial.extended && !deps.firstWordingOpen) {
      skipped += 1;
      continue;
    }
    const first = await deps.claim(trial.trialId, trial.endsAt);
    if (!first) {
      skipped += 1;
      continue;
    }
    try {
      await deps.send(trial.customerEmail, reminderMail(trial));
      sent += 1;
    } catch {
      failed += 1;
      // A release that also fails must not end the pass: the other trials still get their turn.
      try {
        await deps.release(trial.trialId, trial.endsAt);
      } catch {
        deps.log(JSON.stringify({ event: 'trial_reminder_release_failed' }));
      }
    }
  }
  deps.log(JSON.stringify({ event: 'trial_reminder_sweep', sent, skipped, failed }));
  return { sent, skipped, failed };
}
