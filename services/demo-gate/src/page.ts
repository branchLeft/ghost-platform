export const LOGIN_PATH = '/__gate/login';
export const ENTER_PATH = '/__gate/enter';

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

/**
 * The passphrase form. The strings are placeholders: visitor-facing copy is
 * written separately, and the page carries no script so it needs no policy
 * exception at the edge.
 */
export function passphrasePage(returnPath: string, message: string | null): string {
  const notice = message ? `<p role="alert">${escapeHtml(message)}</p>` : '';
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>DEMO_GATE_TITLE</title></head>
<body>
<main>
<h1>DEMO_GATE_HEADING</h1>
${notice}
<form method="post" action="${LOGIN_PATH}">
<input type="hidden" name="r" value="${escapeHtml(safeReturnPath(returnPath))}">
<label for="passphrase">DEMO_GATE_PASSPHRASE_LABEL</label>
<input id="passphrase" name="passphrase" type="password" autocomplete="current-password" required maxlength="256">
<button type="submit">DEMO_GATE_SUBMIT</button>
</form>
</main>
</body>
</html>
`;
}

/** The arrival notices, each an ALL_CAPS placeholder; the wording is written separately. */
export type ArrivalNotice =
  | 'DEMO_ARRIVAL_LINK_INVALID'
  | 'DEMO_ARRIVAL_LINK_EXPIRED'
  | 'DEMO_ARRIVAL_LINK_USED'
  | 'DEMO_ARRIVAL_NOT_READY'
  | 'DEMO_ARRIVAL_TOO_MANY_ATTEMPTS';

function arrivalShell(body: string): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>DEMO_ARRIVAL_TITLE</title></head>
<body>
<main>
<h1>DEMO_ARRIVAL_HEADING</h1>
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
  return arrivalShell(`<p>DEMO_ARRIVAL_READY</p>
<form method="post" action="${ENTER_PATH}">
<input type="hidden" name="t" value="${escapeHtml(token)}">
<button type="submit">DEMO_ARRIVAL_SUBMIT</button>
</form>`);
}

/** The words on the link to the portal's "Your trial" page; the owner writes them. */
export const TRIAL_LINK_WORDS = 'DEMO_TRIAL_LINK_TEXT';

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
  return arrivalShell(`<p role="alert">${notice}</p>${link}`);
}
