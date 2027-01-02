import nodemailer, { type Transporter } from 'nodemailer';
import type { WireMessage } from './drainClient.js';
import { laneReturnPath, type Mx1LaneReturnPaths } from './mx1Lane.js';
import { signOutcomeMessageId } from './outcomeId.js';
import { returnPathFor } from './outcomeReturnPaths.js';
import { mailClassOf } from './sendingTarget.js';
import { singleRecipientEnvelope } from './singleRecipient.js';

export interface DeliveryClientOptions {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  /**
   * The envelope sender of every submission, by lane (`mx1Lane`): mx1 chooses
   * the source IP by its domain. Independent of `outcomes`. Unset, the
   * envelope sender is the row the outcome path chooses, else the From address.
   */
  lanes?: Mx1LaneReturnPaths;
  /**
   * Opt-in. When set, each submission carries a Message-ID that names the
   * message, its claim generation and its spool, and a DSN request for
   * success, failure and delay. `returnPaths` maps a checked domain to its
   * envelope sender (where mx1 sends delivery status notifications): required
   * without `lanes`, and refused beside them. Without lanes, a submission whose
   * checked domain has no row keeps the From address as its envelope sender,
   * and gets no notice request and no signed Message-ID: a notice would go to
   * the sender's own address, so asking for one would fill a customer's inbox
   * with a report for each reader. Unset, a submission has no such Message-ID
   * and no DSN request. The Message-ID is signed with `messageIdKey` (HMAC,
   * bound to the recipient), so a bounce that quotes it can be told from a forgery.
   */
  outcomes?: { returnPaths?: ReadonlyMap<string, string>; messageIdKey: string };
  transporterFactory?: (opts: DeliveryClientOptions) => Transporter;
}

export interface DeliveryClient {
  /**
   * `targetId` names the spool the message came from; only used when outcomes
   * are on. `context.checkedDomain` is the domain the header From check
   * accepted; the outcome row is chosen by it, and never by reading the From
   * line here. The lane follows the kind of mail only (see mx1Lane.ts).
   */
  deliver(
    message: WireMessage,
    targetId?: string,
    context?: { checkedDomain?: string }
  ): Promise<void>;
  close(): void;
}

/**
 * Authenticated SMTP submission to mx1 (HLD §03: "the only two inbound
 * channels anywhere are HTTPS at an edge and authenticated SMTP submission
 * to mx1"). One transporter, reused across every drained host and every
 * message -- this is the one egress connection the whole estate's mail now
 * goes through, which is exactly why the throttle in throttle.ts sits next
 * to it rather than per-host.
 */
export function createDeliveryClient(opts: DeliveryClientOptions): DeliveryClient {
  const makeTransporter = opts.transporterFactory ?? defaultTransporterFactory;
  if (opts.lanes && opts.outcomes?.returnPaths !== undefined) {
    throw new Error(
      'outcomes.returnPaths cannot be set beside lanes: the lane return paths are the envelope sender'
    );
  }
  if (opts.outcomes && !opts.lanes && !opts.outcomes.returnPaths) {
    throw new Error('outcomes need return paths, or lane return paths to send from');
  }
  const transporter = makeTransporter(opts);

  async function deliver(
    message: WireMessage,
    targetId?: string,
    context?: { checkedDomain?: string }
  ): Promise<void> {
    // The lane return path is the envelope sender of every submission, outcome
    // path or not. Without lanes, the row for the checked domain is the envelope
    // sender, when a spool is named; with no row the envelope sender stays the
    // From address, and nothing of the outcome path is requested or signed.
    const sender = opts.lanes
      ? laneReturnPath(opts.lanes, mailClassOf(message.emailId))
      : opts.outcomes && targetId !== undefined
        ? returnPathFor(context?.checkedDomain, opts.outcomes.returnPaths)
        : undefined;
    const outcomeFields =
      opts.outcomes && targetId !== undefined && sender !== undefined
        ? {
            messageId: signOutcomeMessageId(
              { targetId, id: message.id, drainCount: message.drainCount },
              message.to,
              opts.outcomes.messageIdKey
            ),
            dsn: {
              id: message.id,
              return: 'headers' as const,
              notify: ['success', 'failure', 'delay'] as Array<'success' | 'failure' | 'delay'>,
              recipient: message.to,
            },
          }
        : {};
    await transporter.sendMail({
      envelope: singleRecipientEnvelope(sender ?? message.from, message.to),
      ...outcomeFields,
      from: message.from,
      to: message.toName ? { name: message.toName, address: message.to } : message.to,
      replyTo: message.replyTo,
      subject: message.subject,
      html: message.html,
      text: message.text,
      headers: message.headers,
    });
  }

  return {
    deliver,
    close() {
      transporter.close();
    },
  };
}

function defaultTransporterFactory(opts: DeliveryClientOptions): Transporter {
  return nodemailer.createTransport({
    host: opts.host,
    port: opts.port,
    secure: opts.secure,
    auth: { user: opts.user, pass: opts.pass },
    // Nothing is handed over before the greeting, so giving up early here
    // cannot send a message twice. socketTimeout is deliberately left unset:
    // it covers the wait for our mail server's answer after a message is
    // handed over (RFC 5321 section 4.5.3.2.6).
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
  });
}
