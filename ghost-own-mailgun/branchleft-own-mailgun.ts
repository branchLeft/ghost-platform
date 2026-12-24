// Own-Mailgun routing for Ghost's transactional mailer.
//
// A site whose customer chose their own Mailgun sends its single emails through the Mailgun
// domain, region and key saved on Ghost's settings page. Before a key is saved, only the two
// kinds the callers mark with BEFORE_OWN_KEY go through our mail setting; every other email is
// refused. Once a key is saved nothing goes through our mail setting, not even on a Mailgun failure.
//
// Built by esbuild into core/server/lib/mail/branchleft-own-mailgun.js in the image; the mailer's
// send() calls trySend() first. Sites without the switch are untouched.

// A Symbol, not a string: a JSON body can carry any string key, but never a Symbol.
export const BEFORE_OWN_KEY: symbol = Symbol.for('branchleft.mail.beforeOwnKey');

export const REFUSED =
  'This email cannot be sent: this site uses its own Mailgun, and no Mailgun key is saved yet, ' +
  'so only the password-reset link and the sign-in code can be sent.';

export interface MailgunConfig {
  apiKey: string;
  domain: string;
  baseUrl: string;
}

export const BULK_REFUSED =
  'This email cannot be sent: this site uses its own Mailgun, but its configuration sets bulkEmail.mailgun, which Ghost prefers over the saved settings.';

export interface Deps {
  switchOn(): boolean;
  bulkEmailMailgun(): boolean;
  log(line: string): void;
  setting(name: 'mailgun_api_key' | 'mailgun_domain' | 'mailgun_base_url' | 'title'): string | undefined;
  mailgunSend(cfg: MailgunConfig, data: Record<string, unknown>): Promise<unknown>;
  refuse(message: string): Error;
  sendFailed(status: number | undefined): Error;
}

export type MailMessage = Record<string | symbol, unknown>;

/** Names the setting only, never its value. */
function missingSetting(name: string): string {
  return `This email cannot be sent: this site uses its own Mailgun, and the setting ${name} is not saved.`;
}

const ADDRESS_IN_BRACKETS = /<([^<>]+)>\s*$/;

/** Splits a caller's From value into its display name and its address, if any. */
function callerParts(from: unknown): { name?: string; address?: string } {
  if (typeof from !== 'string' || from.trim() === '') {
    return {};
  }
  const match = ADDRESS_IN_BRACKETS.exec(from);
  if (!match) {
    return { address: from.trim() };
  }
  const name = from.slice(0, match.index).trim().replace(/^"|"$/g, '').trim();
  return { name: name || undefined, address: match[1]!.trim() };
}

/** The sender on the customer's Mailgun domain, the caller's name kept, the caller's address as Reply-To. */
export function ownSenderFields(
  message: MailMessage,
  domain: string,
  title: string | undefined,
): { from: string; replyTo?: string } {
  const parts = callerParts(message.from);
  const name = (parts.name || title || domain).replace(/["\\\r\n]/g, '');
  const replyTo = typeof message.replyTo === 'string' && message.replyTo ? message.replyTo : parts.address;
  return {
    from: `"${name}" <noreply@${domain}>`,
    ...(replyTo ? { replyTo } : {}),
  };
}

/**
 * Called first in the mailer's send().
 * - undefined: carry on as today (switch off, or a marked email with no key saved).
 * - a value: the email went through the customer's Mailgun; the mailer returns it.
 * - throws: refused, or the Mailgun send failed; the mailer does not fall back to our transport.
 */
export async function trySend(message: MailMessage, deps: Deps = productionDeps()): Promise<unknown> {
  if (!deps.switchOn()) {
    return undefined;
  }

  if (deps.bulkEmailMailgun()) {
    deps.log(
      'own-mailgun: refused every single email: the site config sets bulkEmail.mailgun, which Ghost prefers over the saved settings',
    );
    throw deps.refuse(BULK_REFUSED);
  }

  // A saved key is what switches the site to its own Mailgun, whatever else is missing.
  const apiKey = deps.setting('mailgun_api_key');
  if (!apiKey) {
    if (message[BEFORE_OWN_KEY] === true) {
      return undefined;
    }
    throw deps.refuse(REFUSED);
  }

  const domain = deps.setting('mailgun_domain');
  if (!domain) {
    throw deps.refuse(missingSetting('mailgun_domain'));
  }
  // Ghost's own default for the base URL is null, and its Mailgun client has no fallback: refuse.
  const baseUrl = deps.setting('mailgun_base_url');
  if (!baseUrl) {
    throw deps.refuse(missingSetting('mailgun_base_url'));
  }

  const sender = ownSenderFields(message, domain, deps.setting('title'));
  const data: Record<string, unknown> = {
    from: sender.from,
    to: message.to,
    subject: message.subject,
    html: message.html,
    text: message.text,
    ...(sender.replyTo ? { 'h:Reply-To': sender.replyTo } : {}),
  };

  try {
    return await deps.mailgunSend({ apiKey, domain, baseUrl }, data);
  } catch (err) {
    const status = (err as { status?: unknown } | null)?.status;
    throw deps.sendFailed(typeof status === 'number' ? status : undefined);
  }
}

/** Ghost's own modules and the Mailgun SDK, loaded only when the mailer runs, not in tests. */
function productionDeps(): Deps {
  const config = require('../../../shared/config');
  const settingsCache = require('../../../shared/settings-cache');
  const errors = require('@tryghost/errors');
  const logging = require('@tryghost/logging');
  return {
    switchOn: () => config.get('mail:ownMailgun') === true,
    bulkEmailMailgun: () => Boolean(config.get('bulkEmail:mailgun')),
    log: (line) => logging.warn(line),
    setting: (name) => {
      const value = settingsCache.get(name);
      return typeof value === 'string' && value !== '' ? value : undefined;
    },
    mailgunSend: async (cfg, data) => {
      // The same construction as Ghost's MailgunClient.getInstance, from the settings only.
      const formData = require('form-data');
      const Mailgun = require('mailgun.js').default;
      const client = new Mailgun(formData).client({
        username: 'api',
        key: cfg.apiKey,
        url: new URL(cfg.baseUrl).origin,
        timeout: 60000,
      });
      return client.messages.create(cfg.domain, data);
    },
    refuse: (message) => new errors.EmailError({ message }),
    sendFailed: (status) =>
      new errors.EmailError({
        message: `Failed to send email through the site's own Mailgun (status ${status ?? 'unknown'}).`,
      }),
  };
}
