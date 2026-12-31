import { GATE_STYLESHEET } from './style.js';

export const LOGIN_PATH = '/__gate/login';
export const ENTER_PATH = '/__gate/enter';

/** The one style element every page carries; its text is the policy's hashed source. */
const STYLE_ELEMENT = `<style>${GATE_STYLESHEET}</style>`;

const MAX_RETURN_PATH = 2048;

/**
 * Where to send the visitor after a correct passphrase. Only a path on this
 * same host: anything that a browser could read as another origin --
 * `//evil`, `/\evil`, a scheme -- or that carries a control character falls
 * back to the root.
 */
export function safeReturnPath(value: string | null | undefined): string {
  if (!value || value.length > MAX_RETURN_PATH) return '/';
  if (!value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) return '/';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(value)) return '/';
  return value;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** The approved wording of the passphrase page, exactly as the owner signed it off. */
const GATE_WORDS = {
  title: 'A PublicPress trial site',
  heading: 'This trial site is private.',
  label: 'The passphrase you were given',
  submit: 'Open the site',
} as const;

/**
 * The notices the passphrase page can show, keyed by the identifier the code
 * and tests use, each mapped to its approved line.
 */
export const GATE_NOTICE_TEXT = {
  DEMO_GATE_WRONG_PASSPHRASE: 'That passphrase did not open this site. Check it and try again.',
  DEMO_GATE_TOO_MANY_ATTEMPTS: 'Too many tries. Wait 15 minutes, then try again.',
} as const;

export type GateNotice = keyof typeof GATE_NOTICE_TEXT;

/**
 * The passphrase form. The page carries no script, and its one inline style
 * element is the stylesheet the policy allows by hash.
 */
export function passphrasePage(returnPath: string, message: GateNotice | null): string {
  const notice = message ? `<p role="alert">${escapeHtml(GATE_NOTICE_TEXT[message])}</p>` : '';
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>${GATE_WORDS.title}</title>${STYLE_ELEMENT}</head>
<body>
<main>
<h1>${GATE_WORDS.heading}</h1>
${notice}
<form method="post" action="${LOGIN_PATH}">
<input type="hidden" name="r" value="${escapeHtml(safeReturnPath(returnPath))}">
<label for="passphrase">${GATE_WORDS.label}</label>
<input id="passphrase" name="passphrase" type="password" autocomplete="current-password" required maxlength="256">
<button type="submit">${GATE_WORDS.submit}</button>
</form>
</main>
</body>
</html>
`;
}

/** The arrival notices, keyed by identifier, each mapped to its approved line. */
export const ARRIVAL_NOTICE_TEXT = {
  DEMO_ARRIVAL_LINK_INVALID:
    'That link did not work. Part of it may be missing: open it again from our email.',
  DEMO_ARRIVAL_LINK_EXPIRED:
    'That link has expired. A link to your site lasts a short time and works once.',
  DEMO_ARRIVAL_LINK_USED: 'That link has already been used. A link works once.',
  DEMO_ARRIVAL_NOT_READY:
    'Your site is not ready yet. Wait a minute, then open the link again: it has not been used up.',
  DEMO_ARRIVAL_TOO_MANY_ATTEMPTS:
    'Too many tries. Wait a while, then open the link from our email again.',
} as const;

export type ArrivalNotice = keyof typeof ARRIVAL_NOTICE_TEXT;

/** The approved top of a trial site's lock screen, above every notice. */
const LOCK_WORDS = {
  heading: 'A PublicPress trial site',
  line: 'We could not open your site.',
} as const;

function arrivalShell(heading: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>DEMO_ARRIVAL_TITLE</title>${STYLE_ELEMENT}</head>
<body>
<main>
<h1>${heading}</h1>
${body}
</main>
</body>
</html>
`;
}

/**
 * The page a valid, unused link opens. It only shows a form: a link is
 * followed by mail scanners and previewers that fetch it without a person, and
 * following it must not use it up. The token is spent by the form's POST.
 */
export function arrivalPage(token: string): string {
  return arrivalShell(
    'DEMO_ARRIVAL_HEADING',
    `<p>DEMO_ARRIVAL_READY</p>
<form method="post" action="${ENTER_PATH}">
<input type="hidden" name="t" value="${escapeHtml(token)}">
<button type="submit">DEMO_ARRIVAL_SUBMIT</button>
</form>`
  );
}

/** The words on the link to the portal's "Your trial" page; the owner writes them. */
export const TRIAL_LINK_WORDS = 'Your trial';

/** The two notices a trial page can fix: an expired link and a used one. */
const TRIAL_NOTICES: ReadonlySet<ArrivalNotice> = new Set<ArrivalNotice>([
  'DEMO_ARRIVAL_LINK_EXPIRED',
  'DEMO_ARRIVAL_LINK_USED',
]);

/**
 * The notice page. With no `trialPageUrl` it is exactly the bare notice, as
 * before the link existed. With one, the expired and used notices gain a link
 * to it; the other notices never do.
 */
export function arrivalNoticePage(notice: ArrivalNotice, trialPageUrl?: string): string {
  const link =
    trialPageUrl !== undefined && TRIAL_NOTICES.has(notice)
      ? `\n<p><a href="${escapeHtml(trialPageUrl)}">${TRIAL_LINK_WORDS}</a></p>`
      : '';
  return arrivalShell(
    LOCK_WORDS.heading,
    `<p>${LOCK_WORDS.line}</p>
<p role="alert">${escapeHtml(ARRIVAL_NOTICE_TEXT[notice])}</p>${link}`
  );
}
