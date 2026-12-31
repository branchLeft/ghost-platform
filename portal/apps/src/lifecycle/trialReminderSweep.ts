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
  readonly siteUrl: string;
  readonly portalUrl: string;
  readonly totalDays: number;
}

/** The mail sent. Every reader-facing word is an ALL_CAPS placeholder until the owner writes it. */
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

export function reminderMail(trial: ReminderTrial): ReminderMail {
  const date = trial.endsAt.toISOString().slice(0, 10);
  const text = [
    'REMINDER_BODY_PLACEHOLDER',
    '',
    `REMINDER_ADDRESS_LABEL_PLACEHOLDER: ${trial.siteUrl}`,
    `REMINDER_DATE_LABEL_PLACEHOLDER: ${date}`,
    `REMINDER_PORTAL_LABEL_PLACEHOLDER: ${trial.portalUrl}`,
    '',
    'REMINDER_FOOTER_PLACEHOLDER',
  ].join('\n');
  return { subject: 'REMINDER_SUBJECT_PLACEHOLDER', text };
}

export interface ReminderSweepDeps {
  readonly trials: () => Promise<readonly ReminderTrial[]>;
  readonly now: () => Date;
  /** Records one reminder for this trial and end date. False when one is already recorded: at most once. */
  readonly claim: (trialId: string, endsAt: Date) => Promise<boolean>;
  /** Undoes a claim after a failed send, so the next sweep retries it. */
  readonly release: (trialId: string, endsAt: Date) => Promise<void>;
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
    const first = await deps.claim(trial.trialId, trial.endsAt);
    if (!first) {
      skipped += 1;
      continue;
    }
    try {
      await deps.send(trial.customerEmail, reminderMail(trial));
      sent += 1;
    } catch {
      await deps.release(trial.trialId, trial.endsAt);
      failed += 1;
    }
  }
  deps.log(JSON.stringify({ event: 'trial_reminder_sweep', sent, skipped, failed }));
  return { sent, skipped, failed };
}
