import type { TenantScope } from 'ghost-platform-portal-data/tenant';
import { PromotionError } from './promotionError.js';
import {
  PROFESSIONAL_FAILED_PATH,
  PROFESSIONAL_LIMITED_PATH,
  PROFESSIONAL_PATH,
  PROFESSIONAL_SEND_PATH,
  PROFESSIONAL_SENT_PATH,
  renderNotForThisTenant,
  renderProfessionalFailed,
  renderProfessionalForm,
  renderProfessionalLimited,
  renderProfessionalSent,
} from './promotionPages.js';
import {
  NO_ROUTES,
  readKind,
  type KindReader,
  type PromotionAction,
  type PromotionPage,
  type RouteSet,
} from './essentialsRoutes.js';
import { MESSAGE_DELIMITER } from './supportContext.js';
import { SupportLimiter } from './supportLimiter.js';
import type { SupportMailer, SupportMessage, SupportSettings } from './supportMailer.js';
import { SupportTicketError } from './supportTicketError.js';
import { assertHeaderValue, validateContact, validateMessage } from './supportValidation.js';
import { NO_RECORDER, type TicketRecorder } from './ticketRecorder.js';

/** The fixed part of every enquiry's subject; the tenant identifier follows. */
export const ENQUIRY_SUBJECT_PREFIX = 'PROFESSIONAL_ENQUIRY';

/** The screen line in the body, so a reader can tell an enquiry from a support ticket at a glance. */
export const ENQUIRY_SCREEN = 'PROFESSIONAL';

/** Counts one sent enquiry for the bound tenant: the owner console's count. */
export interface EnquiryRecorder {
  recordProfessionalEnquiry(scope: TenantScope): Promise<void>;
}

export interface EnquirySubmitterOptions {
  readonly reader: KindReader;
  readonly mailer: SupportMailer;
  readonly recipient: string;
  readonly sender: string;
  readonly limiter: SupportLimiter;
  readonly enquiries: EnquiryRecorder;
  /** One line per enquiry that was sent but could not be counted: the error name only. */
  readonly onError?: (line: string) => void;
  /** Holds the enquiry as a ticket once the mail has gone; absent, nothing is held. */
  readonly recorder?: TicketRecorder;
}

/**
 * Turns one posted form into one email, through the support mail path: the
 * same mailer port, the same validation and the same kind of limiter, and then
 * holds it as a ticket for the owner. Only
 * `contact` and `message` are read from the form. The tenant identifier is the
 * session's scope and the tenant's name is never asked for or sent.
 */
export class EnquirySubmitter {
  readonly #options: EnquirySubmitterOptions;

  /** @throws SupportTicketError INVALID_HEADER_VALUE when the recipient or sender is unusable. */
  constructor(options: EnquirySubmitterOptions) {
    assertHeaderValue(options.recipient);
    assertHeaderValue(options.sender);
    this.#options = options;
  }

  /**
   * Returns the path to redirect to: the sent page, or the limited page when
   * the tenant is over its limit.
   *
   * @throws {PromotionError} NOT_A_DEMO or READ_FAILED.
   * @throws SupportTicketError INVALID_CONTACT, EMPTY_MESSAGE, MESSAGE_TOO_LONG,
   *   INVALID_MESSAGE or INVALID_HEADER_VALUE, before anything is recorded or sent;
   *   SEND_FAILED when the mail did not go and nothing holds the enquiry.
   */
  async submit(scope: TenantScope, form: URLSearchParams): Promise<string> {
    const contact = validateContact(form.get('contact') ?? '');
    const message = validateMessage(form.get('message') ?? '');
    if ((await readKind(this.#options.reader, scope)) !== 'DEMO') {
      throw new PromotionError('NOT_A_DEMO');
    }
    if (!this.#options.limiter.tryTake(scope.tenantId)) return PROFESSIONAL_LIMITED_PATH;
    const mail: SupportMessage = {
      to: this.#options.recipient,
      from: this.#options.sender,
      replyTo: contact,
      subject: `${ENQUIRY_SUBJECT_PREFIX} ${scope.tenantId}`,
      body: `TENANT_ID: ${scope.tenantId}\nSCREEN: ${ENQUIRY_SCREEN}\n\n${MESSAGE_DELIMITER}\n${message}`,
    };
    assertMailHeaders(mail);
    // Recorded before the email is tried, so a mail that fails loses no enquiry
    // and the owner's list holds it. A count that fails to record never fails the
    // request: the failure is logged by name and the tenant still goes on.
    try {
      await this.#options.enquiries.recordProfessionalEnquiry(scope);
    } catch (error) {
      this.#options.onError?.(
        JSON.stringify({
          event: 'professional_enquiry_not_counted',
          error: error instanceof Error ? error.name : typeof error,
        })
      );
    }
    const held = await (this.#options.recorder ?? NO_RECORDER).record(
      scope.tenantId,
      'professional-enquiry',
      { contact, message }
    );
    try {
      await this.#options.mailer.send(mail);
    } catch (error) {
      this.#options.onError?.(
        JSON.stringify({
          event: 'professional_enquiry_not_sent',
          error: error instanceof Error ? error.name : typeof error,
        })
      );
      // The saved page is shown only when the ticket is held. Otherwise nothing
      // keeps the enquiry, so the failure is refused as a send failure is on main.
      if (held) return PROFESSIONAL_FAILED_PATH;
      throw new SupportTicketError(
        'SEND_FAILED',
        error instanceof Error ? { cause: error } : undefined
      );
    }
    return PROFESSIONAL_SENT_PATH;
  }
}

function assertMailHeaders(message: SupportMessage): void {
  for (const header of [message.to, message.from, message.replyTo, message.subject]) {
    assertHeaderValue(header);
  }
}

/**
 * The Professional enquiry: a form and one email, one row counted for the
 * owner console, and then one ticket held for the owner through the
 * provisioning API when the portal has it. The email is the enquiry and goes
 * as it always did; a count or a ticket that cannot be recorded does not fail
 * the request. With no mail settings the screens do not exist, as for support.
 */
export function createProfessionalRoutes(
  settings: SupportSettings | undefined,
  reader: KindReader,
  clock: () => number,
  enquiries: EnquiryRecorder,
  onError?: (line: string) => void,
  recorder?: TicketRecorder
): RouteSet {
  if (settings === undefined) return NO_ROUTES;
  const submitter = new EnquirySubmitter({
    reader,
    mailer: settings.mailer,
    recipient: settings.recipient,
    sender: settings.sender,
    limiter: new SupportLimiter(clock),
    enquiries,
    ...(onError === undefined ? {} : { onError }),
    ...(recorder === undefined ? {} : { recorder }),
  });
  const pages: Record<string, PromotionPage> = {
    [PROFESSIONAL_PATH]: async (scope) =>
      (await readKind(reader, scope)) === 'DEMO'
        ? renderProfessionalForm()
        : renderNotForThisTenant(),
    [PROFESSIONAL_SENT_PATH]: async () => renderProfessionalSent(),
    [PROFESSIONAL_FAILED_PATH]: async () => renderProfessionalFailed(),
    [PROFESSIONAL_LIMITED_PATH]: async () => renderProfessionalLimited(),
  };
  const actions: Record<string, PromotionAction> = {
    [PROFESSIONAL_SEND_PATH]: (scope, _identity, form) => submitter.submit(scope, form),
  };
  return { nav: [{ label: 'Professional', href: PROFESSIONAL_PATH }], pages, actions };
}
