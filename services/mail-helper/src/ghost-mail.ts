// The rule for mail that goes to the site's spool before a Mailgun key is saved. Be strict about what goes out,
// not about how it came in: from the incoming mail this takes only one link or one code, and writes a new mail
// from a fixed template here. No header, part, attachment or free text of the incoming mail is carried over.
//
// Ghost's wording, English, from the Ghost 6.85.0 sources:
//   set-password subject "Reset Password": ghost/core/server/auth/passwordreset.ts (messages.resetPassword)
//   set-password body:                     ghost/core/server/lib/mail/templates/reset-password.html
//   set-password link:                     passwordreset.ts (urlJoin(adminUrl, 'reset', token, '/'))
//   token encoding:                        @tryghost/security encodeBase64, packages/security/lib/url.ts in TryGhost/framework
//   sign-in subject:                       ghost/core/server/auth/emails/sign-in-code.ts (`${code} is your Ghost sign in verification code`)
//   sign-in body:                          ghost/core/server/auth/emails/signin.ts (English strings)
//   sign-in code:                          six digits (ghost/shared/better-auth/plugins/device-verification.ts)
// Nothing here reads a database or the network. Every match is a literal prefix with bounded repeats.

import { randomUUID } from 'node:crypto';

export type RecipientVerdict =
  | { ok: true; address: string }
  | { ok: false; reason: 'recipient_not_ascii' | 'recipient_malformed' };

/** True when any character is past ASCII (code point above 0x7f). */
function hasNonAscii(text: string): boolean {
  for (const ch of text) {
    if ((ch.codePointAt(0) ?? 0) > 0x7f) return true;
  }
  return false;
}
const ONE_ADDRESS = /^[a-z0-9._%+-]{1,64}@[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63}){1,8}$/;

/** One plain ASCII address, lower-cased. Whether it is a staff row is checked against the database by the caller. */
export function checkRecipient(raw: string): RecipientVerdict {
  if (raw.length > 320) return { ok: false, reason: 'recipient_malformed' };
  if (hasNonAscii(raw)) return { ok: false, reason: 'recipient_not_ascii' };
  const lower = raw.toLowerCase();
  if (!ONE_ADDRESS.test(lower)) return { ok: false, reason: 'recipient_malformed' };
  return { ok: true, address: lower };
}

export type FindResult<T> = { ok: true; value: T } | { ok: false; reason: string };

/** Ghost's token alphabet is base64 with '+' and '/' made URL-safe and the padding removed: A-Z a-z 0-9 _ - only. */
const TOKEN_MAX = 512;
const RESET_LINK = new RegExp(
  `(?<![A-Za-z0-9_./-])(https://HOST)/ghost/reset/[A-Za-z0-9_-]{1,${TOKEN_MAX}}/(?![A-Za-z0-9_./?#%~-])`,
  'g'
);

const CODE_SUBJECT = /^(\d{6}) is your Ghost sign in verification code$/;
/** A six-digit element: `>` then optional blanks, the digits, optional blanks, `<`. Blanks are capped, so no backtracking. */
const CODE_ELEMENT = />[ \t\r\n]{0,8}(\d{6})[ \t\r\n]{0,8}</g;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The one set-password link for this site, in the HTML or the text part. Two different links, or none, is a refusal.
 * A link to another host is not counted; it is simply not carried over.
 */
export function findResetLink(html: string, text: string, siteOrigin: string): FindResult<string> {
  const re = new RegExp(
    RESET_LINK.source.replace('HOST', escapeRegExp(siteOrigin.slice('https://'.length))),
    'g'
  );
  const links = new Set<string>();
  for (const m of html.matchAll(re)) links.add(m[0]);
  for (const m of text.matchAll(re)) links.add(m[0]);
  if (links.size === 0) return { ok: false, reason: 'reset_link_missing' };
  if (links.size > 1) return { ok: false, reason: 'reset_link_ambiguous' };
  return { ok: true, value: [...links][0]! };
}

/**
 * The six digits of the English subject, which Ghost does not translate. The body's code element must show that
 * same code and no other.
 */
export function findSignInCode(subject: string, html: string): FindResult<string> {
  const subjectMatch = CODE_SUBJECT.exec(subject);
  if (subjectMatch === null) return { ok: false, reason: 'code_subject_unknown' };
  const code = subjectMatch[1]!;
  const shown = new Set<string>();
  for (const m of html.matchAll(CODE_ELEMENT)) shown.add(m[1]!);
  if (shown.size === 0) return { ok: false, reason: 'code_missing' };
  if (shown.size > 1 || !shown.has(code)) return { ok: false, reason: 'code_ambiguous' };
  return { ok: true, value: code };
}

/** What goes out: a subject and the body lines. The headers are written by buildMail. */
export interface OutMail {
  subject: string;
  lines: string[];
}

export interface Incoming {
  subject: string;
  html?: string | undefined;
  text?: string | undefined;
}

/** Decides from the incoming mail alone whether it is a staff set-password mail or a staff sign-in code. */
export function ghostMailFor(input: Incoming, siteOrigin: string): FindResult<OutMail> {
  const host = siteOrigin.slice('https://'.length);
  const html = input.html ?? '';
  if (CODE_SUBJECT.test(input.subject)) {
    const code = findSignInCode(input.subject, html);
    if (!code.ok) return code;
    return {
      ok: true,
      value: {
        subject: `${code.value} is your Ghost sign in verification code`,
        lines: [
          'Sign in verification',
          '',
          `For security verification, enter the code below to sign in to ${host}:`,
          '',
          code.value,
          '',
          "If you didn't try to sign in recently, you can safely ignore this email to deny access.",
        ],
      },
    };
  }
  const link = findResetLink(html, input.text ?? '', siteOrigin);
  if (!link.ok) return link;
  return {
    ok: true,
    value: {
      subject: 'Reset Password',
      lines: [
        'Hey there!',
        '',
        `You can use this link to create a new password for your account on ${host}:`,
        '',
        link.value,
        '',
        'If you have any trouble, you should contact your site administrator for help.',
      ],
    },
  };
}

/** The whole message as the spool receives it: our headers, one recipient, the fixed body, ASCII only. */
export function buildMail(
  out: OutMail,
  o: { from: string; host: string; to: string; now?: Date; messageId?: string }
): string {
  const head = [
    `From: ${o.from}`,
    `To: ${o.to}`,
    `Subject: ${out.subject}`,
    `Date: ${(o.now ?? new Date()).toUTCString()}`,
    `Message-ID: ${o.messageId ?? `<${randomUUID()}@${o.host}>`}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 7bit',
    '',
  ];
  return [...head, ...out.lines, ''].join('\r\n');
}
