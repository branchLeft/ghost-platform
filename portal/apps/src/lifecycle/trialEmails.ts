import type { InlineAttachment } from '../tenant/supportMailer.js';
import { TRIAL_EMAIL_WORDMARK_PNG_BASE64 } from './trialEmailWordmark.js';

/** A trial email: its subject, plain-text part, HTML part and the pictures the HTML shows. */
export interface TrialEmail {
  readonly subject: string;
  readonly text: string;
  readonly html: string;
  readonly attachments: readonly InlineAttachment[];
}

export interface TrialReadyInput {
  readonly siteUrl: string;
  readonly passphrase: string;
  readonly endsAt: Date;
  /** The front door's trial page: where a trial holder sees their trial and opens their site. */
  readonly trialPageUrl: string;
}

export interface TrialReminderInput {
  readonly siteUrl: string;
  readonly endsAt: Date;
  readonly portalUrl: string;
  /** The length of the trial in days: one block each, the last two left empty. */
  readonly totalDays: number;
}

/** Refused input. The message names the rule and never the value. */
export class TrialEmailError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TrialEmailError';
  }
}

export const WORDMARK_CONTENT_ID = 'publicpress-wordmark';

const FOOTER = 'PublicPress, operated by BRANCHLEFT LTD';

/** The owner-approved reminder words: the subject and the plain-text body. */
export const REMINDER_SUBJECT = 'Your trial is ending soon';
export const REMINDER_BODY =
  'Your PublicPress trial site is about to end. You can extend it once yourself from your trial page. To keep it after that, email us at contact@branchleft.co.uk.';

const DATE_FORMAT = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London',
  weekday: 'long',
  day: 'numeric',
  month: 'long',
  year: 'numeric',
});
const FONT_SANS = 'Jost, system-ui, Arial, sans-serif';
const FONT_MONO = "'Courier Prime', 'Courier New', monospace";
const BLUE = '#3255a4';
const ESCAPES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};
const PHONE_RULE =
  '@media only screen and (max-width: 480px) { .pp-title { font-size: 22px !important; } .pp-pass { font-size: 17px !important; } }';

const H1 = `margin:0 0 20px;font-family:${FONT_SANS};font-size:24px;line-height:1.25;font-weight:500;`;
const P = `max-width:480px;margin:0 auto 16px;font-family:${FONT_SANS};font-size:16px;line-height:1.5;`;
const SMALL = `margin:8px 0 0;font-family:${FONT_SANS};font-size:12px;line-height:1.5;color:#5a5a55;`;
const ADDRESS = `margin:0 auto 18px;font-family:${FONT_MONO};font-size:14px;line-height:1.5;color:#5a5a55;word-break:break-all;`;
const BUTTON = `display:inline-block;margin:12px 0 8px;padding:10px 24px;background:${BLUE};color:#ffffff;border-radius:4px;text-decoration:none;font-weight:500;font-family:${FONT_SANS};`;
const BUTTON_LINE = `display:inline-block;margin:12px 0 8px;padding:8px 22px;background:none;color:${BLUE};border:2px solid ${BLUE};border-radius:4px;text-decoration:none;font-weight:500;font-family:${FONT_SANS};`;
const LINK = `color:${BLUE};`;

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ESCAPES[ch] ?? ch);
}

/** The address without trailing slashes. Refuses anything that is not an https address. */
function httpsBase(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new TrialEmailError('a trial email link must be an https address');
  }
  if (parsed.protocol !== 'https:') {
    throw new TrialEmailError('a trial email link must be an https address');
  }
  return value.replace(/\/+$/, '');
}

function londonDate(endsAt: Date): string {
  if (Number.isNaN(endsAt.getTime())) throw new TrialEmailError('the trial end date is not a date');
  return DATE_FORMAT.format(endsAt).replace(/,/g, '');
}

function checkDays(totalDays: number): void {
  if (!Number.isInteger(totalDays) || totalDays < 2 || totalDays > 366) {
    throw new TrialEmailError('a trial lasts between two and 366 days');
  }
}

function wordmark(): InlineAttachment {
  return {
    filename: 'wordmark.png',
    contentId: WORDMARK_CONTENT_ID,
    contentType: 'image/png',
    content: Buffer.from(TRIAL_EMAIL_WORDMARK_PNG_BASE64, 'base64'),
  };
}

function logo(): string {
  return `<img src="cid:${WORDMARK_CONTENT_ID}" width="218" height="44" alt="PublicPress" style="display:block;margin:0 auto 24px;width:218px;height:44px;border:0;">`;
}

/** One table-based centred column, at most 600px, every style inline but the phone rule. */
function page(subject: string, inner: string): string {
  return [
    '<!DOCTYPE html>',
    '<html lang="en"><head><meta charset="UTF-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(subject)}</title>`,
    `<style>${PHONE_RULE}</style>`,
    '</head>',
    '<body style="margin:0;padding:0;background:#ffffff;">',
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td align="center" style="padding:0 8px;">',
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;background:#fafaf7;color:#000000;font-family:${FONT_SANS};"><tr><td align="center" style="padding:32px 24px 28px;">`,
    inner,
    '</td></tr></table>',
    '</td></tr></table>',
    '</body></html>',
  ].join('\n');
}

/** The approved words of the link to the trial page; the arrow is U+2192. */
const TRIAL_PAGE_LINK_TEXT = 'Manage your trial \u2192';

function readyHtml(site: string, trialPage: string, passphrase: string, date: string): string {
  const ghost = `${site}/ghost`;
  return [
    logo(),
    `<h1 class="pp-title" style="${H1}">Your trial site is ready.</h1>`,
    `<p style="${P}">It sits behind a passphrase, so only the people you give it to can see it.</p>`,
    '<table role="presentation" align="center" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:416px;margin:8px auto 12px;"><tr><td align="center" style="padding:12px 16px 14px;background:#ffe800;border:2px solid #000000;">',
    `<span style="display:block;font-family:${FONT_SANS};font-size:15px;">Passphrase</span>`,
    `<b class="pp-pass" style="display:block;font-family:${FONT_MONO};font-size:21px;line-height:1.3;word-break:break-all;">${escapeHtml(passphrase)}</b>`,
    '</td></tr></table>',
    `<a href="${escapeHtml(ghost)}" style="${BUTTON}">Start writing</a>`,
    `<p style="${ADDRESS}">${escapeHtml(ghost)}</p>`,
    `<a href="${escapeHtml(site)}" style="${BUTTON_LINE}">See your site</a>`,
    `<p style="${ADDRESS}">${escapeHtml(site)}</p>`,
    '<div style="max-width:416px;margin:12px auto 24px;padding:20px 0 0;border-top:2px solid #000000;">',
    `<p style="${P}margin-bottom:10px;">Yours until <b>${escapeHtml(date)}</b></p>`,
    `<p style="${P}">Keep it on our Essentials plan, or it is deleted after that date.</p>`,
    `<p style="${P}"><a href="${escapeHtml(trialPage)}" style="${LINK}">${TRIAL_PAGE_LINK_TEXT}</a></p>`,
    '</div>',
    `<p style="${SMALL}">${FOOTER}</p>`,
  ].join('\n');
}

/** One block per day of the trial, in rows of seven; the last two are left empty. */
function dayBlocks(totalDays: number): string {
  const cells = Array.from({ length: totalDays }, (_, i) => (i < totalDays - 2 ? BLUE : '#ffffff'));
  const rows: string[] = [];
  for (let start = 0; start < cells.length; start += 7) {
    const row = cells
      .slice(start, start + 7)
      .map(
        (background) =>
          `<td width="40" height="16" style="width:40px;height:16px;border:2px solid #000000;background:${background};font-size:0;line-height:0;">&nbsp;</td>`
      );
    rows.push(`<tr>${row.join('')}</tr>`);
  }
  return `<table role="presentation" aria-hidden="true" align="center" cellpadding="0" cellspacing="4" border="0" style="margin:0 auto 14px;"><tbody>${rows.join('')}</tbody></table>`;
}

function reminderHtml(site: string, portal: string, date: string, totalDays: number): string {
  return [
    logo(),
    `<h1 class="pp-title" style="${H1}">${REMINDER_SUBJECT}</h1>`,
    '<div style="max-width:416px;margin:0 auto 20px;">',
    `<p style="${P}margin-bottom:10px;">Yours until <b>${escapeHtml(date)}</b></p>`,
    dayBlocks(totalDays),
    '</div>',
    `<p style="${P}">${REMINDER_BODY}</p>`,
    `<a href="${escapeHtml(portal)}" style="${BUTTON}">Open your portal</a>`,
    `<p style="${ADDRESS}">${escapeHtml(portal)}</p>`,
    `<p style="${P}">Your site: <a href="${escapeHtml(site)}" style="${LINK}">${escapeHtml(site)}</a></p>`,
    `<p style="${SMALL}">${FOOTER}</p>`,
  ].join('\n');
}

/**
 * The email that tells the owner a trial site is ready, with its passphrase.
 * This email carries the passphrase; the reminder does not.
 *
 * @throws TrialEmailError when a link is not https or the date is not a date
 */
export function trialReadyEmail(input: TrialReadyInput): TrialEmail {
  const site = httpsBase(input.siteUrl);
  const trialPage = httpsBase(input.trialPageUrl);
  const date = londonDate(input.endsAt);
  const subject = 'Your trial site is ready';
  const text = [
    'Your trial site is ready. It sits behind a passphrase, so only the people you give it to can see it.',
    '',
    `Address: ${site}`,
    `Passphrase: ${input.passphrase}`,
    `Start writing: ${site}/ghost`,
    `Yours until: ${date}`,
    '',
    'Keep it on our Essentials plan, or it is deleted after that date.',
    `${TRIAL_PAGE_LINK_TEXT} ${trialPage}`,
    '',
    FOOTER,
  ].join('\n');
  return {
    subject,
    text,
    html: page(subject, readyHtml(site, trialPage, input.passphrase, date)),
    attachments: [wordmark()],
  };
}

/**
 * The reminder sent two days before a trial site is deleted. It carries no passphrase.
 *
 * @throws TrialEmailError when a link is not https, the date is not a date, or the length is not 2 to 366 days
 */
export function trialReminderEmail(input: TrialReminderInput): TrialEmail {
  const site = httpsBase(input.siteUrl);
  const portal = httpsBase(input.portalUrl);
  const date = londonDate(input.endsAt);
  checkDays(input.totalDays);
  const subject = REMINDER_SUBJECT;
  const text = REMINDER_BODY;
  return {
    subject,
    text,
    html: page(subject, reminderHtml(site, portal, date, input.totalDays)),
    attachments: [wordmark()],
  };
}

const CONTACT_ADDRESS = 'contact@branchleft.co.uk';

/**
 * The email sent when a trial has ended. It has no site, date or passphrase, so it takes no input.
 * The contact address is the text of a mailto link.
 */
export function trialEndedEmail(): TrialEmail {
  const subject = 'Your trial site has ended';
  const text = [
    'Your trial has ended.',
    '',
    'Thank you for trying PublicPress. Your trial site is being deleted.',
    `If you would like a paid site, we would love to hear from you: ${CONTACT_ADDRESS}`,
    '',
    FOOTER,
  ].join('\n');
  const inner = [
    logo(),
    `<h1 class="pp-title" style="${H1}">Your trial has ended.</h1>`,
    `<p style="${P}">Thank you for trying PublicPress. Your trial site is being deleted.</p>`,
    `<p style="${P}">If you would like a paid site, we would love to hear from you: <a href="mailto:${CONTACT_ADDRESS}" style="${LINK}">${CONTACT_ADDRESS}</a></p>`,
    `<p style="${SMALL}">${FOOTER}</p>`,
  ].join('\n');
  return { subject, text, html: page(subject, inner), attachments: [wordmark()] };
}
