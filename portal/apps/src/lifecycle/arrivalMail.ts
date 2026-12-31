import type { OwnerMailer } from './ownerMailer.js';
import { trialReadyEmail } from './trialEmails.js';

/** The fields of an arrival the trial mail uses: a structural copy of the broker's `Arrival`. */
export interface TrialArrival {
  readonly address: string;
  readonly hostname: string;
  readonly passphrase: string;
  readonly expiresAt: Date;
}

export interface TrialArrivalSenderDeps {
  /** The owner's existing one-message mailer: no second mailer, no second login. */
  readonly mailer: OwnerMailer;
  /** The demo zone the site addresses sit under (the estate's `zones.demoZone`). */
  readonly demoZone: string;
  /** The "Your trial" page address, already validated. */
  readonly trialPageUrl: string;
}

/**
 * Sends the "your trial site is ready" email to the arrival's own address and to
 * nobody else: no copy, no token, no sign-in link. Its words and design are
 * `trialReadyEmail`'s; this adds none. A failed send throws the mailer's coded
 * error, which carries no address and no passphrase.
 */
export function createTrialArrivalSender(
  deps: TrialArrivalSenderDeps
): (arrival: TrialArrival) => Promise<void> {
  return async (arrival) => {
    const mail = trialReadyEmail({
      siteUrl: `https://${arrival.hostname}.${deps.demoZone}`,
      passphrase: arrival.passphrase,
      endsAt: arrival.expiresAt,
      trialPageUrl: deps.trialPageUrl,
    });
    await deps.mailer.send({
      to: arrival.address,
      subject: mail.subject,
      text: mail.text,
      html: mail.html,
      attachments: mail.attachments,
    });
  };
}
