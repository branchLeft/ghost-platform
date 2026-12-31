import type { OwnerMailer } from './ownerMailer.js';
import type { ReminderSink } from './reminderSend.js';
import { trialEndedEmail } from './trialEmails.js';

/** Thrown when a real address is not on the arrival setting's list. Nothing is sent; the claim is released. */
export class EndedNotAcceptedError extends Error {
  constructor() {
    super('ended mail address not accepted');
    this.name = 'EndedNotAcceptedError';
  }
}

export interface TrialEndedSenderDeps {
  /** The test mail sink: holds reserved `.invalid` addresses only, as the reminder's does. */
  readonly sink: ReminderSink;
  /** The owner's existing one-message mailer: no second mailer, no second login. */
  readonly mailer: OwnerMailer;
  /** The arrival setting's list. Undefined means nobody: no real address is mailed. */
  readonly accepts: ((address: string) => boolean) | undefined;
  readonly log: (line: string) => void;
}

/**
 * Sends the "your trial has ended" email to the customer's address and to nobody else.
 * Its words are `trialEndedEmail`'s; this adds none. A reserved `.invalid` test address is held
 * by the test sink and never reaches SMTP. Any other address is mailed only when the arrival
 * setting lists it; otherwise the send throws, so the sweep releases the claim. A failed send
 * throws the mailer's coded error, which carries no address.
 */
export function createTrialEndedSender(deps: TrialEndedSenderDeps): (to: string) => Promise<void> {
  return async (to) => {
    const mail = trialEndedEmail();
    const held = await deps.sink.put(to, { subject: mail.subject, text: mail.text });
    if (held === 'stored') {
      deps.log(JSON.stringify({ event: 'trial_ended_diverted' }));
      return;
    }
    if (deps.accepts?.(to.trim().toLowerCase()) !== true) {
      deps.log(JSON.stringify({ event: 'trial_ended_not_accepted' }));
      throw new EndedNotAcceptedError();
    }
    await deps.mailer.send({
      to,
      subject: mail.subject,
      text: mail.text,
      html: mail.html,
      attachments: mail.attachments,
    });
  };
}
