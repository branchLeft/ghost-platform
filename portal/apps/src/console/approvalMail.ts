import type { OwnerMailer } from '../lifecycle/ownerMailer.js';

/**
 * The mail a customer gets when the owner approves their Essentials request. Its words are
 * ALL_CAPS placeholders until the owner writes them: nothing here is reader-facing copy yet.
 */
export const APPROVAL_MAIL_SUBJECT = 'ESSENTIALS_APPROVED_SUBJECT';
export const APPROVAL_MAIL_BODY = 'ESSENTIALS_APPROVED_BODY';

/** Sends the approval mail to one address. It never throws: a failed send is logged by name only. */
export type ApprovalMailSender = (to: string) => Promise<void>;

export interface ApprovalMailDeps {
  /** The transactional mailer, the same one-message path the lifecycle's owner copy uses. */
  readonly mailer: OwnerMailer;
  /** One line per failed send: the event and the error's name, never the address or the text. */
  readonly log: (line: string) => void;
}

/**
 * Builds the sender the owner console calls after an Essentials approval is recorded. The address
 * is the request's verified sign-up address and is sent to nobody else: no copy, no token.
 */
export function createApprovalMailSender(deps: ApprovalMailDeps): ApprovalMailSender {
  return async (to) => {
    try {
      await deps.mailer.send({ to, subject: APPROVAL_MAIL_SUBJECT, text: APPROVAL_MAIL_BODY });
    } catch (error) {
      deps.log(
        JSON.stringify({
          event: 'essentials_approval_mail_failed',
          error: error instanceof Error ? error.name : 'Error',
        })
      );
    }
  };
}
