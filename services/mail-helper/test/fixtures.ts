// Raw messages. The two kinds that can pass are Ghost's own templates rendered with ordinary values; the rest are
// shaped like the mail Ghost sends for other events. Test data only: addresses are on reserved .test names.

import {
  RESET_PASSWORD_HTML,
  SIGN_IN_CODE_HTML_NEW_DEVICE,
  SIGN_IN_CODE_HTML_NO_NEW_DEVICE,
} from '../src/templates.js';
import { visibleWords } from '../src/classify.js';

export const SITE = 'https://site.test';
export const STAFF = 'staff.one@site-owner.test';
export const MEMBER = 'reader@example.test';
export const CALLER_NAME = 'Caller Person';
export const CALLER = 'caller.private@example.test';
export const TOKEN = 'Qk1x_9-abcD';
export const CODE = '482913';

export interface Part {
  subject: string;
  text?: string;
  html?: string;
}

export function encodeSubject(subject: string): string {
  // Non-ASCII subjects (the staff notices use emoji) go in RFC 2047 base64 words.
  if (/^[\x20-\x7e]*$/.test(subject)) return subject;
  return `=?UTF-8?B?${Buffer.from(subject, 'utf8').toString('base64')}?=`;
}

export function mime(o: {
  from?: string;
  fromName?: string;
  to: string | string[];
  cc?: string;
  replyTo?: string;
  part: Part;
}): string {
  const from = o.from ?? CALLER;
  const fromHeader = o.fromName ? `"${o.fromName}" <${from}>` : `<${from}>`;
  const to = Array.isArray(o.to) ? o.to.join(', ') : o.to;
  const headers = [
    `From: ${fromHeader}`,
    `To: ${to}`,
    ...(o.cc ? [`Cc: ${o.cc}`] : []),
    ...(o.replyTo ? [`Reply-To: ${o.replyTo}`] : []),
    `Subject: ${encodeSubject(o.part.subject)}`,
    `Date: Thu, 24 Dec 2026 12:00:00 +0000`,
    `Message-ID: <fixture-${Math.random().toString(36).slice(2)}@example.test>`,
    'MIME-Version: 1.0',
  ];
  const { text, html } = o.part;
  if (text !== undefined && html !== undefined) {
    return [
      ...headers,
      'Content-Type: multipart/alternative; boundary="bnd"',
      '',
      '--bnd',
      'Content-Type: text/plain; charset=utf-8',
      '',
      text,
      '--bnd',
      'Content-Type: text/html; charset=utf-8',
      '',
      html,
      '--bnd--',
      '',
    ].join('\r\n');
  }
  if (html !== undefined) {
    return [...headers, 'Content-Type: text/html; charset=utf-8', '', html, ''].join('\r\n');
  }
  return [...headers, 'Content-Type: text/plain; charset=utf-8', '', text ?? '', ''].join('\r\n');
}

/** Ghost's own placeholder fill: every {{name}} is replaced; an unknown name is a test bug. */
export function render(template: string, values: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => {
    const v = values[name];
    if (v === undefined) throw new Error(`no value for ${name}`);
    return v;
  });
}

export const ORDINARY_TITLE = 'Ordinary Blog';

export function resetHtml(overrides: Partial<Record<string, string>> = {}): string {
  return render(RESET_PASSWORD_HTML, {
    siteTitle: ORDINARY_TITLE,
    siteUrl: SITE,
    siteDomain: 'site.test',
    resetUrl: `${SITE}/ghost/reset/${TOKEN}/`,
    recipientEmail: STAFF,
    ...overrides,
  });
}

export function codeHtml(
  newDevice = true,
  overrides: Partial<Record<string, string>> = {}
): string {
  const template = newDevice ? SIGN_IN_CODE_HTML_NEW_DEVICE : SIGN_IN_CODE_HTML_NO_NEW_DEVICE;
  return render(template, {
    siteTitle: ORDINARY_TITLE,
    email: STAFF,
    siteDomain: 'site.test',
    siteUrl: SITE,
    siteLogo: `${SITE}/content/images/logo.png`,
    token: CODE,
    device: 'Chrome, macOS',
    location: 'London, England, United Kingdom',
    time: '24 Dec 2026, 13:20 UTC',
    ...overrides,
  });
}

/** The text part Ghost's converter would show: the same words as the HTML. */
export function wordsOf(html: string): string {
  return visibleWords(html).join(' ');
}

const resetPart = (overrides: Partial<Record<string, string>> = {}) => {
  const html = resetHtml(overrides);
  return { subject: 'Reset Password', html, text: wordsOf(html) };
};

const codePart = (newDevice = true) => {
  const html = codeHtml(newDevice);
  return {
    subject: `${CODE} is your Ghost sign in verification code`,
    html,
    text: undefined as string | undefined,
  };
};

const other = (subject: string, html: string): Part => ({ subject, html });

export const KINDS = {
  staffReset: resetPart(),
  staffResetNoText: { subject: 'Reset Password', html: resetHtml() } satisfies Part,
  staffDeviceCode: codePart(true),
  staffDeviceCodeNoNewDevice: codePart(false),
  staffResetTranslated: { subject: 'Passwort zurücksetzen', html: resetHtml() } satisfies Part,
  invitation: other(
    'You have been invited to join Blog',
    `<a href="${SITE}/ghost/signup/tok123/">Accept invitation</a>`
  ),
  staffNotice: other(
    '🎉 Paid subscription started',
    `<a href="${SITE}/ghost/#/settings/staff/x/email-notifications">Manage</a><a href="${SITE}/ghost/">Admin</a>`
  ),
  staffNoticeSixDigits: other(
    '🔔 New sign-in 482913',
    `<p>Code 482913 was used</p><a href="${SITE}/ghost/">Admin</a>`
  ),
  memberCode: {
    subject: 'Your signin verification code is 482913',
    text: `Enter the code 482913 or click here to sign in ${SITE}/members/?token=abc&action=signin`,
    html: `<a href="${SITE}/members/?token=abc&action=signin&otc_verification=x">sign in</a>`,
  } satisfies Part,
  memberLink: other('Signin!', `<a href="${SITE}/members/?token=abc&action=signin">Sign in</a>`),
  resetToOtherSite: other(
    'Reset Password',
    `<a href="https://other.example.test/ghost/reset/Qk1x/">Reset Password</a>`
  ),
  deviceSubjectWithMembersLink: other(
    `${CODE} is your Ghost sign in verification code`,
    `<a href="${SITE}/members/?token=abc">x</a>`
  ),
  unknownShape: other('Weekly digest', `<p>Hello there</p>`),
} satisfies Record<string, Part>;
