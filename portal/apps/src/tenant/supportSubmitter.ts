import type { HealthView, TenantScope } from 'ghost-platform-portal-data/tenant';
import { buildContextLines, renderTicketBody } from './supportContext.js';
import type { SupportLimiter } from './supportLimiter.js';
import type { SupportMailer, SupportMessage } from './supportMailer.js';
import type { RecordedScreen } from './supportScreens.js';
import { SupportTicketError } from './supportTicketError.js';
import { assertHeaderValue, validateContact, validateMessage } from './supportValidation.js';
import { NO_RECORDER, type TicketRecorder } from './ticketRecorder.js';

/** Where a sent ticket lands. Fixed: nothing from the request names it. */
export const SENT_PATH = '/support/sent';

/** Where a ticket over the limit lands. */
export const LIMITED_PATH = '/support/limited';

/** The fixed part of every ticket's subject; the tenant identifier follows. */
export const SUBJECT_PREFIX = 'SUPPORT_TICKET';

/**
 * A fixed category a route gives its ticket: the subject's first word, a fixed
 * suffix, the lines that lead the body, and the page a sent ticket lands on.
 * Every value is written in source; none comes from the request.
 */
export interface TicketCategory {
  readonly subject: string;
  readonly subjectSuffix: string;
  readonly lines: readonly string[];
  readonly sentPath: string;
}

/** The two reads a ticket needs, both bound to the session's scope. `TenantDb` satisfies it. */
export interface SupportReader {
  ownRegistration(scope: TenantScope): Promise<{ readonly tenantId: string } | null>;
  ownHealth(scope: TenantScope): Promise<HealthView | null>;
}

export interface TicketSubmitterOptions {
  readonly reader: SupportReader;
  readonly mailer: SupportMailer;
  readonly recipient: string;
  readonly sender: string;
  readonly limiter: SupportLimiter;
  /** Holds the ticket for the owner once the mail has gone; absent, nothing is held. */
  readonly recorder?: TicketRecorder;
}

/**
 * Turns one posted form into one email, and then holds it as a ticket. Only the
 * `contact` and `message` fields are read. The tenant identifier, the health and the version come from
 * fresh reads bound to the session's scope, and the screen from the caller:
 * nothing else in the request reaches the email.
 */
export class TicketSubmitter {
  readonly #options: TicketSubmitterOptions;

  /** @throws {SupportTicketError} INVALID_HEADER_VALUE when the recipient or sender is unusable. */
  constructor(options: TicketSubmitterOptions) {
    assertHeaderValue(options.recipient);
    assertHeaderValue(options.sender);
    this.#options = options;
  }

  /**
   * Returns the path to redirect to: the sent page, or the limited page when
   * the tenant is over its limit.
   *
   * @throws {SupportTicketError} INVALID_CONTACT, EMPTY_MESSAGE, MESSAGE_TOO_LONG,
   *   INVALID_MESSAGE, TENANT_NOT_REGISTERED, READ_FAILED, INVALID_HEADER_VALUE or SEND_FAILED.
   */
  async submit(
    screen: RecordedScreen,
    scope: TenantScope,
    form: URLSearchParams,
    category?: TicketCategory
  ): Promise<string> {
    const contact = validateContact(form.get('contact') ?? '');
    const message = validateMessage(form.get('message') ?? '');
    if (!this.#options.limiter.tryTake(scope.tenantId)) return LIMITED_PATH;
    const registration = await this.#read(() => this.#options.reader.ownRegistration(scope));
    if (registration === null) throw new SupportTicketError('TENANT_NOT_REGISTERED');
    const health = await this.#read(() => this.#options.reader.ownHealth(scope));
    const context = buildContextLines({ tenantId: registration.tenantId, health, screen });
    // A category is fixed by the route that calls us, never by the request; its lines lead the body.
    const subject = category?.subject ?? SUBJECT_PREFIX;
    await this.#deliver({
      to: this.#options.recipient,
      from: this.#options.sender,
      replyTo: contact,
      subject: `${subject} ${registration.tenantId}${category?.subjectSuffix ?? ''}`,
      body: renderTicketBody([...(category?.lines ?? []), ...context], message),
    });
    // The mail is the delivery and has gone; the record is the owner's list and never fails the request.
    // The owner's list says which category a ticket is in, so an objection is not read as a question.
    const recorded = category ? `${category.lines.join('\n')}\n\n${message}` : message;
    await (this.#options.recorder ?? NO_RECORDER).record(registration.tenantId, 'support', {
      contact,
      message: recorded,
    });
    return category?.sentPath ?? SENT_PATH;
  }

  /** A failed read becomes a refusal, so the shell logs its name and not a driver's. */
  async #read<T>(read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (error) {
      throw new SupportTicketError(
        'READ_FAILED',
        error instanceof Error ? { cause: error } : undefined
      );
    }
  }

  async #deliver(message: SupportMessage): Promise<void> {
    for (const header of [message.to, message.from, message.replyTo, message.subject]) {
      assertHeaderValue(header);
    }
    try {
      await this.#options.mailer.send(message);
    } catch (error) {
      throw new SupportTicketError(
        'SEND_FAILED',
        error instanceof Error ? { cause: error } : undefined
      );
    }
  }
}
