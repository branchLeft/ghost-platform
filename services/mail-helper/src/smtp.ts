// The SMTP front door Ghost connects to, and the one decision made for each message.
// A 250 is given only after the spool or the customer's Mailgun has accepted the message.
// One time limit covers the whole send. No message is queued.

import { SMTPServer, type SMTPServerSession } from 'smtp-server';
import nodemailer from 'nodemailer';
import { simpleParser, type AddressObject } from 'mailparser';
import { buildMail, checkRecipient, ghostMailFor } from './ghost-mail.js';
import { parseBaseUrl, sendViaMailgun, type MailgunOutcome } from './mailgun.js';
import {
  DatabaseUnavailable,
  isStaffAddress,
  readMailSettings,
  type MailSettings,
  type SendDb,
} from './store.js';
import type { Verdict, VerdictLine } from './log.js';

export interface Counters {
  forwarded: number;
  sent: number;
  refused: number;
  deferred: number;
}

export function newCounters(): Counters {
  return { forwarded: 0, sent: 0, refused: 0, deferred: 0 };
}

export interface SpoolSender {
  send(envelope: { from: string; to: string }, raw: Buffer): Promise<MailgunOutcome>;
}

/** Forwards the raw message to the site's spool over SMTP, and says how the spool answered. */
export function createSpoolSender(o: {
  host: string;
  port: number;
  user?: string | undefined;
  password?: string | undefined;
}): SpoolSender {
  const transport = nodemailer.createTransport({
    host: o.host,
    port: o.port,
    secure: false,
    ignoreTLS: true,
    auth:
      o.user !== undefined && o.password !== undefined
        ? { user: o.user, pass: o.password }
        : undefined,
    connectionTimeout: 5000,
    greetingTimeout: 5000,
    socketTimeout: 10000,
    pool: false,
  });
  return {
    async send(envelope, raw) {
      try {
        await transport.sendMail({ envelope: { from: envelope.from, to: [envelope.to] }, raw });
        return { kind: 'accepted' };
      } catch (err) {
        const code = (err as { responseCode?: number }).responseCode;
        if (code !== undefined && code >= 500 && code < 600)
          return { kind: 'permanent', errorClass: 'spool_refused' };
        if (code !== undefined && code >= 400 && code < 500)
          return { kind: 'temporary', errorClass: 'spool_deferred' };
        return { kind: 'temporary', errorClass: 'spool_unreachable' };
      }
    },
  };
}

export interface HelperDeps {
  siteUrl: string;
  senderAddress: string;
  budgetMs: number;
  maxMessageBytes: number;
  maxSessions: number;
  openDb: () => SendDb;
  spool: SpoolSender;
  fetch: typeof fetch;
  log: (line: VerdictLine) => void;
  counters: Counters;
}

export interface Incoming {
  envelopeFrom: string | null;
  rcpts: string[];
  raw: Buffer;
}

export interface Reply {
  code: number;
  text: string;
}

interface Result {
  reply: Reply;
  line: VerdictLine;
}

const DEFERRED_TEXT = '4.7.1 Temporary failure, try again later';

function refused(reason: string, text: string, mode?: VerdictLine['mode']): Result {
  return {
    reply: { code: 550, text: `5.7.1 ${text}` },
    line: { verdict: 'refused', class: reason, ...(mode ? { mode } : {}) },
  };
}

function deferred(reason: string, mode?: VerdictLine['mode']): Result {
  return {
    reply: { code: 451, text: DEFERRED_TEXT },
    line: { verdict: 'deferred', class: reason, ...(mode ? { mode } : {}) },
  };
}

/** The class name a database failure carries into the verdict; never the driver's text. */
function classOf(err: unknown): string {
  return err instanceof DatabaseUnavailable ? err.errorClass : 'database_query_failed';
}

function asOne(addresses: AddressObject | AddressObject[] | undefined): number {
  if (!addresses) return 0;
  const list = Array.isArray(addresses) ? addresses : [addresses];
  return list.reduce((n, a) => n + a.value.length, 0);
}

function addressText(obj: AddressObject | AddressObject[] | undefined): string | undefined {
  if (!obj) return undefined;
  return Array.isArray(obj) ? obj.map((a) => a.text).join(', ') : obj.text;
}

const DOMAIN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

/** The display name of the caller, cut to something a From header can carry safely. */
function safeName(name: string | undefined): string {
  return (name ?? '')
    .replace(/[^\x20-\x7e]|["\\<>]/g, '')
    .trim()
    .slice(0, 78);
}

async function decide(
  inc: Incoming,
  deps: HelperDeps,
  signal: AbortSignal,
  db: SendDb
): Promise<Result> {
  if (inc.rcpts.length !== 1) return refused('recipient_count', 'Only one recipient per message');
  const rc = checkRecipient(inc.rcpts[0]!);
  if (!rc.ok) return refused(rc.reason, 'Recipient is not one plain address');

  let parsed;
  try {
    parsed = await simpleParser(inc.raw);
  } catch {
    return refused('message_unparseable', 'Message could not be read');
  }
  if (asOne(parsed.to) > 1 || parsed.cc !== undefined)
    return refused('recipient_count', 'Only one recipient per message');

  let settings: MailSettings;
  try {
    settings = await readMailSettings(db);
  } catch (err) {
    return deferred(classOf(err));
  }

  const hasKey = settings.apiKey !== null;
  const hasDomain = settings.domain !== null;
  // A key without a domain, or a domain without a key, is "being set up": refuse everything, never fall back.
  if (hasKey !== hasDomain) {
    const missing = hasKey ? 'mailgun_domain' : 'mailgun_api_key';
    return refused('setting_missing', `Mail is not set up: ${missing} is not set`);
  }

  if (settings.apiKey !== null && settings.domain !== null) {
    return sendViaCustomer(
      deps,
      signal,
      settings.apiKey,
      settings.domain,
      settings.baseUrl,
      parsed,
      rc.address
    );
  }
  return sendViaSpool(inc, deps, db, parsed, rc.address);
}

async function sendViaCustomer(
  deps: HelperDeps,
  signal: AbortSignal,
  apiKey: string,
  domainRaw: string,
  baseRaw: string | null,
  parsed: Awaited<ReturnType<typeof simpleParser>>,
  to: string
): Promise<Result> {
  const domain = domainRaw.toLowerCase();
  if (domain.length > 253 || !DOMAIN.test(domain)) {
    return refused('setting_invalid', 'Mail is not set up: mailgun_domain is not valid', 'mailgun');
  }
  const base = parseBaseUrl(baseRaw);
  if (base === null) {
    return refused(
      'setting_invalid',
      'Mail is not set up: mailgun_base_url is not an allowed Mailgun address',
      'mailgun'
    );
  }
  const fromAddress = parsed.from?.value[0]?.address;
  if (!fromAddress) return refused('from_missing', 'Message has no sender', 'mailgun');

  const name = safeName(parsed.from?.value[0]?.name);
  const from = name === '' ? `noreply@${domain}` : `"${name}" <noreply@${domain}>`;
  const replyTo = addressText(parsed.replyTo) ?? fromAddress;

  const outcome = await sendViaMailgun({
    base,
    domain,
    apiKey,
    from,
    to,
    replyTo,
    subject: parsed.subject ?? '',
    text: parsed.text ?? '',
    ...(typeof parsed.html === 'string' ? { html: parsed.html } : {}),
    signal,
    fetchImpl: deps.fetch,
  });
  if (outcome.kind === 'accepted')
    return {
      reply: { code: 250, text: '2.0.0 Accepted' },
      line: { verdict: 'sent', mode: 'mailgun' },
    };
  if (outcome.kind === 'permanent') {
    return refused(
      outcome.errorClass,
      'Mail could not be sent by the configured provider',
      'mailgun'
    );
  }
  return deferred(outcome.errorClass, 'mailgun');
}

async function sendViaSpool(
  inc: Incoming,
  deps: HelperDeps,
  db: SendDb,
  parsed: Awaited<ReturnType<typeof simpleParser>>,
  to: string
): Promise<Result> {
  const found = ghostMailFor(
    {
      subject: parsed.subject ?? '',
      html: typeof parsed.html === 'string' ? parsed.html : undefined,
      text: typeof parsed.text === 'string' ? parsed.text : undefined,
    },
    deps.siteUrl
  );
  if (!found.ok)
    return refused(found.reason, 'This message is not sent by this mail path', 'spool');

  let staff: boolean;
  try {
    staff = await isStaffAddress(db, to);
  } catch (err) {
    return deferred(classOf(err), 'spool');
  }
  if (!staff) return refused('recipient_not_staff', 'Recipient is not a staff account', 'spool');

  // The spool gets the fixed mail only: nothing of the incoming message, its headers or its parts.
  // From and MAIL FROM are the same configured address: the spool checks both against the site's sending domain.
  const from = deps.senderAddress;
  const raw = Buffer.from(
    buildMail(found.value, { from, host: new URL(deps.siteUrl).host, to })
  );
  const outcome = await deps.spool.send({ from, to }, raw);
  if (outcome.kind === 'accepted')
    return {
      reply: { code: 250, text: '2.0.0 Accepted' },
      line: { verdict: 'forwarded', mode: 'spool' },
    };
  if (outcome.kind === 'permanent')
    return refused(outcome.errorClass, 'The spool refused this message', 'spool');
  return deferred(outcome.errorClass, 'spool');
}

/**
 * One message, one time limit. The decision runs beside a timer; when the timer wins, the send is aborted
 * and the caller gets a 4xx. Counts and the log line are written once, here, by whichever result won.
 */
export async function handleMessage(inc: Incoming, deps: HelperDeps): Promise<Reply> {
  const controller = new AbortController();
  const db = deps.openDb();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<Result>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      db.abort();
      resolve(deferred('budget_exceeded'));
    }, deps.budgetMs);
  });
  const attempt = decide(inc, deps, controller.signal, db).catch(() => deferred('internal_error'));
  let result: Result;
  try {
    result = await Promise.race([attempt, limit]);
  } finally {
    clearTimeout(timer);
    await db.close();
  }
  const verdict: Verdict = result.line.verdict;
  if (verdict === 'forwarded') deps.counters.forwarded++;
  else if (verdict === 'sent') deps.counters.sent++;
  else if (verdict === 'refused') deps.counters.refused++;
  else deps.counters.deferred++;
  deps.log(result.line);
  return result.reply;
}

function withCode(err: Error, code: number): Error {
  return Object.assign(err, { responseCode: code });
}

export function createMailServer(deps: HelperDeps): SMTPServer {
  const server = new SMTPServer({
    secure: false,
    authOptional: true,
    disabledCommands: ['AUTH'],
    hideSTARTTLS: true,
    logger: false,
    size: deps.maxMessageBytes,
    maxClients: deps.maxSessions,
    // Recipients are counted here only to stop a flood. A message with two or more is refused as a whole at DATA:
    // refusing the second RCPT alone would let the first address receive it, and a client reads that as sent.
    onRcptTo(_address, session: SMTPServerSession, callback) {
      if (session.envelope.rcptTo.length >= 10) {
        return callback(withCode(new Error('Too many recipients'), 550));
      }
      callback();
    },
    onData(stream, session: SMTPServerSession, callback) {
      const chunks: Buffer[] = [];
      let total = 0;
      let tooLarge = false;
      stream.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > deps.maxMessageBytes) tooLarge = true;
        else chunks.push(chunk);
      });
      stream.on('end', () => {
        if (tooLarge) return callback(withCode(new Error('Message is too large'), 552));
        const from = session.envelope.mailFrom;
        const inc: Incoming = {
          envelopeFrom: from ? from.address : null,
          rcpts: session.envelope.rcptTo.map((r) => r.address),
          raw: Buffer.concat(chunks),
        };
        handleMessage(inc, deps).then(
          (reply) => {
            if (reply.code === 250) callback(null, 'Accepted');
            else callback(withCode(new Error(reply.text), reply.code));
          },
          () => callback(withCode(new Error(DEFERRED_TEXT), 451))
        );
      });
    },
  });
  server.on('error', () => deps.log({ verdict: 'refused', class: 'session_error' }));
  return server;
}
