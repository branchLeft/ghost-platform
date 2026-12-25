// Ghost-shaped mail. Each builder makes the message the way Ghost 6.85 does: nodemailer (Ghost's own mailer library),
// a Sender header, an HTML part and a text part, and the link in the body twice. Titles carry &, " and <, as a
// real site title can. The sign-in body is German, because the body is translated on a non-English site; its subject
// and its code are not. Test data only: addresses are on reserved .test names.

import nodemailer from 'nodemailer';

export const SITE = 'https://site.test';
/** The sending address the helper is set with; its domain is the site's registered sending domain. */
export const SENDER = 'hello@slug.sites.example';
export const STAFF = 'staff.one@site-owner.test';
export const MEMBER = 'reader@example.test';
export const CALLER_NAME = 'Caller Person';
export const CALLER = 'caller.private@example.test';
export const TOKEN = 'Qk1x_9-abcD';
export const CODE = '482913';
export const RESET_LINK = `${SITE}/ghost/reset/${TOKEN}/`;

const TITLE = 'Tom & Jerry "Daily" <Beta>';
const TITLE_HTML = 'Tom &amp; Jerry &quot;Daily&quot; &lt;Beta&gt;';
const GHOST_FROM = `"${TITLE}" <noreply@site.test>`;

export interface MailOpts {
  from?: string;
  to?: string | string[];
  cc?: string;
  replyTo?: string;
  subject: string;
  text?: string;
  html?: string;
  headers?: Record<string, string>;
  attachments?: Array<{ filename: string; content: string }>;
}

const transport = nodemailer.createTransport({
  streamTransport: true,
  buffer: true,
  newline: 'crlf',
});

/** The bytes nodemailer writes for this message: what Ghost hands to SMTP. */
export async function build(o: MailOpts): Promise<string> {
  const info = await transport.sendMail({
    from: GHOST_FROM,
    headers: { Sender: GHOST_FROM },
    ...o,
  });
  return (info.message as Buffer).toString('utf8');
}

function resetHtml(links: string[]): string {
  const anchors = links
    .map((l) => `<p><a href="${l}" style="color: #15212A;">${l}</a></p>`)
    .join('\n');
  return `<!doctype html><html><body>
<img src="https://static.ghost.org/v4.0.0/images/ghost-orb-2.png" width="60" height="60" />
<p class="title">Hey there!</p>
<p>You can use this link to create a new password for your account on <strong>${TITLE_HTML}</strong>:</p>
${anchors}
<p>If you have any trouble, you should contact your site administrator for help.</p>
<p class="small">This email was sent from <a href="${SITE}">${SITE}</a> to <a href="mailto:${STAFF}">${STAFF}</a></p>
</body></html>`;
}

/** Ghost's set-password mail (passwordreset.ts): subject "Reset Password", the link twice in the text part. */
export function resetMail(links: string[] = [RESET_LINK], extra: Partial<MailOpts> = {}): MailOpts {
  const text = [
    'Hey there!',
    '',
    `You can use this link to create a new password for your account on ${TITLE}:`,
    '',
    ...links.flatMap((l) => [l, '', l, '']),
    'If you have any trouble, you should contact your site administrator for help.',
    '',
    `This email was sent from ${SITE} to ${STAFF}`,
  ].join('\n');
  return {
    subject: 'Reset Password',
    to: STAFF,
    html: resetHtml(links),
    text,
    ...extra,
  };
}

/** Ghost's staff sign-in code (sign-in-code.ts, signin.ts): English subject, six digits, body in German. */
export function codeMail(code = CODE, extra: Partial<MailOpts> = {}): MailOpts {
  const html = `<!doctype html><html><body>
<p>Anmeldebestätigung</p>
<p>Für die Sicherheitsprüfung geben Sie den unten stehenden Code ein, um sich bei ${TITLE_HTML} anzumelden:</p>
<h2 style="letter-spacing: 5px;">${code}</h2>
<p>Falls Sie sich nicht kürzlich anmelden wollten, können Sie diese E-Mail ignorieren.</p>
</body></html>`;
  const text = [
    'Anmeldebestätigung',
    '',
    `Für die Sicherheitsprüfung geben Sie den unten stehenden Code ein, um sich bei ${TITLE} anzumelden:`,
    '',
    code,
    '',
    'Falls Sie sich nicht kürzlich anmelden wollten, können Sie diese E-Mail ignorieren.',
  ].join('\n');
  return {
    subject: `${code} is your Ghost sign in verification code`,
    to: STAFF,
    html,
    text,
    ...extra,
  };
}

/** A member's sign-in code: a member address, so never a staff recipient. */
export function memberCodeMail(): MailOpts {
  return {
    subject: `Your signin verification code is ${CODE}`,
    to: MEMBER,
    html: `<p>Enter the code ${CODE} or click here to sign in <a href="${SITE}/members/?token=x&action=signin">${SITE}/members/</a></p>`,
    text: `Enter the code ${CODE} or click here to sign in ${SITE}/members/?token=x&action=signin`,
  };
}

/** A staff notice (a new member signed up): not a sign-in mail, so refused unless it carries one reset link. */
export function staffNoticeMail(): MailOpts {
  return {
    subject: '🎉 Free member signup',
    to: STAFF,
    html: `<p>A new free member joined ${TITLE_HTML}.</p><p><a href="${SITE}/ghost/#/members">View members</a></p>`,
    text: `A new free member joined ${TITLE}. View members: ${SITE}/ghost/#/members`,
  };
}

export function invitationMail(): MailOpts {
  return {
    subject: `You have been invited to join ${TITLE}`,
    to: MEMBER,
    html: `<p>Join <a href="${SITE}/ghost/signup/zzzz/">${SITE}/ghost/signup/zzzz/</a></p>`,
    text: `Join ${SITE}/ghost/signup/zzzz/`,
  };
}
