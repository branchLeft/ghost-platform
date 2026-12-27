/** A picture carried in the message and shown where its HTML refers to its content id. */
export interface InlineAttachment {
  readonly filename: string;
  readonly contentId: string;
  readonly contentType: string;
  readonly content: Buffer;
}

/**
 * One email, every header value already checked for line breaks and NUL. With no
 * `html` it is plain text, as a support ticket always is.
 */
export interface SupportMessage {
  readonly to: string;
  readonly from: string;
  readonly replyTo: string;
  readonly subject: string;
  readonly body: string;
  readonly html?: string;
  readonly attachments?: readonly InlineAttachment[];
}

/**
 * The outside dependency that delivers a support ticket. The tenant portal
 * defines the port and never chooses a transport; whoever builds the portal
 * injects an implementation. A rejection means the message was not sent.
 */
export interface SupportMailer {
  send(message: SupportMessage): Promise<void>;
}

/** What `createTenantPortal` needs to offer support tickets; absent, there are none. */
export interface SupportSettings {
  readonly mailer: SupportMailer;
  /** Where tickets go. An injected value, never a literal in source. */
  readonly recipient: string;
  /** The address tickets are sent from. An injected value, never a literal in source. */
  readonly sender: string;
}
