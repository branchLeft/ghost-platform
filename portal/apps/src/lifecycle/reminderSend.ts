import type { ReminderMail } from './trialReminderSweep.js';

/** The part of the test mail sink the reminder uses. It holds mail for reserved `.invalid` addresses only. */
export interface ReminderSink {
  put(
    address: string,
    mail: { readonly subject: string; readonly text: string }
  ): Promise<string> | string;
}

/** The part of the owner mailer the reminder uses: real SMTP. */
export interface ReminderMailer {
  send(mail: {
    readonly to: string;
    readonly subject: string;
    readonly text: string;
  }): Promise<void>;
}

/** Thrown when a real address is not on the arrival setting's list. Nothing is sent; the claim is released. */
export class ReminderNotAcceptedError extends Error {
  constructor() {
    super('reminder address not accepted');
    this.name = 'ReminderNotAcceptedError';
  }
}

export interface ReminderSendDeps {
  readonly sink: ReminderSink;
  readonly mailer: ReminderMailer;
  /** The arrival setting's list. Undefined means nobody: no real address is mailed. */
  readonly accepts: ((address: string) => boolean) | undefined;
  readonly log: (line: string) => void;
}

/**
 * Routes one reminder. A reserved `.invalid` test address is held by the test sink and never
 * reaches SMTP. Any other address is mailed over SMTP only when the arrival setting lists it;
 * otherwise nothing is sent and the send throws, so the sweep releases the claim.
 */
export function createReminderSend(
  deps: ReminderSendDeps
): (to: string, mail: ReminderMail) => Promise<void> {
  return async (to, mail) => {
    const held = await deps.sink.put(to, { subject: mail.subject, text: mail.text });
    if (held === 'stored') {
      deps.log(JSON.stringify({ event: 'trial_reminder_diverted' }));
      return;
    }
    if (deps.accepts?.(to.trim().toLowerCase()) !== true) {
      deps.log(JSON.stringify({ event: 'trial_reminder_not_accepted' }));
      throw new ReminderNotAcceptedError();
    }
    await deps.mailer.send({ to, subject: mail.subject, text: mail.text });
  };
}
