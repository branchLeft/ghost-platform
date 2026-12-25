import type { SendMailOptions } from 'nodemailer';

/**
 * The SMTP envelope of every submission, on both sending routes: one sender and
 * the one address the message was checked and counted for. Always given, because
 * without it nodemailer collects the recipients from every To, Cc and Bcc header.
 */
export function singleRecipientEnvelope(
  from: string,
  to: string
): NonNullable<SendMailOptions['envelope']> {
  // An address object is taken whole; text is split at each comma. The published
  // types know only the text form.
  return { from, to: { name: '', address: to } as unknown as string };
}
