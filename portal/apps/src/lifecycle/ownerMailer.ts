import {
  createSmtpSupportMailer,
  type SmtpSupportMailerOptions,
} from '../tenant/supportSmtpMailer.js';
import type { InlineAttachment } from '../tenant/supportMailer.js';
import { assertHeaderValue } from '../tenant/supportValidation.js';

/**
 * One message to one address: plain text, and optionally an HTML part and the
 * inline pictures it shows. It is the broker's `OwnerMailer`
 * (controlPlaneDemoOwnerCopy.ts) in structural form: that interface's `to` is
 * a branded address string, which this one accepts as the plain string it is.
 * This package does not import the broker's types for it.
 */
export interface OwnerMail {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly html?: string;
  readonly attachments?: readonly InlineAttachment[];
}

export interface OwnerMailer {
  send(mail: OwnerMail): Promise<void>;
}

/**
 * The support mailer's transport options (host, port, security, login, timeouts,
 * the certificate settings a test may touch) plus the one address the mail is
 * sent from.
 */
export interface OwnerMailerOptions extends SmtpSupportMailerOptions {
  readonly sender: string;
}

/**
 * An `OwnerMailer` over the support mailer's own SMTP transport, so the owner's
 * copy of a passphrase leaves by exactly the path a support ticket does: submission
 * over TLS, the server's certificate always verified, no cleartext login. A failed
 * send throws the support mailer's coded error, which holds no address, no body and
 * no text the server sent back.
 *
 * @throws SupportTicketError (INVALID_HEADER_VALUE) when the address or subject is not one line; nothing is sent
 */
export function createOwnerMailer(options: OwnerMailerOptions): OwnerMailer {
  const { sender, ...transportOptions } = options;
  const transport = createSmtpSupportMailer(transportOptions);
  return {
    async send(mail: OwnerMail): Promise<void> {
      assertHeaderValue(mail.to);
      assertHeaderValue(mail.subject);
      await transport.send({
        from: sender,
        to: mail.to,
        replyTo: sender,
        subject: mail.subject,
        body: mail.text,
        ...(mail.html === undefined ? {} : { html: mail.html }),
        ...(mail.attachments === undefined ? {} : { attachments: mail.attachments }),
      });
    },
  };
}
