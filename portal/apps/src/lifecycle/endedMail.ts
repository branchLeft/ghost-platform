import type { OwnerMailer } from './ownerMailer.js';
import { trialEndedEmail } from './trialEmails.js';

export interface TrialEndedSenderDeps {
  /** The owner's existing one-message mailer: no second mailer, no second login. */
  readonly mailer: OwnerMailer;
}

/**
 * Sends the "your trial has ended" email to the customer's address and to nobody else.
 * Its words are `trialEndedEmail`'s; this adds none. A failed send throws the mailer's
 * coded error, which carries no address.
 */
export function createTrialEndedSender(
  deps: TrialEndedSenderDeps
): (to: string) => Promise<void> {
  return async (to) => {
    const mail = trialEndedEmail();
    await deps.mailer.send({
      to,
      subject: mail.subject,
      text: mail.text,
      html: mail.html,
      attachments: mail.attachments,
    });
  };
}
