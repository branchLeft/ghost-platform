// Raw messages shaped like Ghost v6.85.0's own mail, from the bodies and subjects in the design table.
// Test data only: every address is on a reserved .test name and every link is on the test site.

export const SITE = 'https://site.test';
export const STAFF = 'staff.one@site-owner.test';
export const MEMBER = 'reader@example.test';
export const CALLER_NAME = 'Caller Person';
export const CALLER = 'caller.private@example.test';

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
    'Content-Type: multipart/alternative; boundary="bnd"',
  ];
  const body = [
    '--bnd',
    'Content-Type: text/plain; charset=utf-8',
    '',
    o.part.text ?? '',
    '--bnd',
    'Content-Type: text/html; charset=utf-8',
    '',
    o.part.html ?? '',
    '--bnd--',
    '',
  ];
  return [...headers, '', ...body].join('\r\n');
}

const device = (code: string) => ({
  subject: `${code} is your Ghost sign in verification code`,
  text: `Your verification code is ${code}`,
  html: `<p>Your verification code is ${code}</p><a href="${SITE}">${SITE}</a><a href="mailto:${STAFF}">${STAFF}</a>`,
});

export const KINDS = {
  staffReset: {
    subject: 'Reset Password',
    text: `Reset your password: ${SITE}/ghost/reset/Qk1x_9-abcD/`,
    html: `<p>Reset your password</p><a href="${SITE}/ghost/reset/Qk1x_9-abcD/">Reset Password</a><a href="${SITE}">${SITE}</a><a href="mailto:${STAFF}">${STAFF}</a>`,
  },
  staffResetTranslated: {
    subject: 'Passwort zurücksetzen',
    html: `<a href="${SITE}/ghost/reset/Qk1x_9-abcD/">Passwort zurücksetzen</a>`,
  },
  staffDeviceCode: device('482913'),
  invitation: {
    subject: 'You have been invited to join Blog',
    html: `<a href="${SITE}/ghost/signup/tok123/">Accept invitation</a>`,
  },
  staffNotice: {
    subject: '🎉 Paid subscription started',
    html: `<a href="${SITE}/ghost/#/settings/staff/x/email-notifications">Manage</a><a href="${SITE}/ghost/">Admin</a>`,
  },
  staffNoticeSixDigits: {
    subject: '🔔 New sign-in 482913',
    html: `<p>Code 482913 was used</p><a href="${SITE}/ghost/">Admin</a>`,
  },
  memberCode: {
    subject: 'Your signin verification code is 482913',
    text: `Enter the code 482913 or click here to sign in ${SITE}/members/?token=abc&action=signin`,
    html: `<a href="${SITE}/members/?token=abc&action=signin&otc_verification=x">sign in</a>`,
  },
  memberLink: {
    subject: 'Signin!',
    html: `<a href="${SITE}/members/?token=abc&action=signin">Sign in</a>`,
  },
  resetToOtherSite: {
    subject: 'Reset Password',
    html: `<a href="https://other.example.test/ghost/reset/Qk1x/">Reset Password</a>`,
  },
  deviceSubjectWithMembersLink: {
    subject: '482913 is your Ghost sign in verification code',
    html: `<a href="${SITE}/members/?token=abc">x</a>`,
  },
  unknownShape: {
    subject: 'Weekly digest',
    html: `<p>Hello there</p>`,
  },
} satisfies Record<string, Part>;
