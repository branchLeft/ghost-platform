import type { OwnerMailer } from './ownerMailer.js';
import { trialEndedEmail } from './trialEmails.js';

/** The part of the test mail sink the ended mail uses. It holds mail for reserved `.invalid` addresses only. */
export interface EndedSink {
  put(
    address: string,
    mail: { readonly subject: string; readonly text: string }
  ): Promise<string> | string;
}

/** Thrown when a real address is not on the arrival setting's list. Nothing is sent; the claim is released. */
export class EndedNotAcceptedError extends Error {
  constructor() {
    super('ended mail address not accepted');
    this.name = 'EndedNotAcceptedError';
  }
}

export interface TrialEndedSenderDeps {
  /** The owner's existing one-message mailer: no second mailer, no second login. */
  readonly mailer: OwnerMailer;
  /** Holds mail for reserved `.invalid` test addresses, which never reach SMTP. */
  readonly sink: EndedSink;
  /** The arrival setting's list. Undefined means nobody: no real address is mailed. */
  readonly accepts: ((address: string) => boolean) | undefined;
  /** One line of JSON per event. Counts only: never an address. */
  readonly log: (line: string) => void;
}

/**
 * Routes the "your trial has ended" email to the customer's address and to nobody else. A reserved
 * `.invalid` test address is held by the test sink and never reaches SMTP. Any other address is
 * mailed only when the arrival setting lists it; otherwise nothing is sent and the send throws, so
 * the sweep releases its claim (the same gate the trial reminder uses).
 * Its words are `trialEndedEmail`'s; this adds none. A failed send throws the mailer's coded error,
 * which carries no address.
 */
export function createTrialEndedSender(
  deps: TrialEndedSenderDeps
): (to: string) => Promise<void> {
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
