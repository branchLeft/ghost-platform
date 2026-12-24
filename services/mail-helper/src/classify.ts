// Before a key, a message passes only if it is one of the two mails Ghost 6.85 sends to staff, word for word:
// the subject is Ghost's, the HTML is Ghost's template with its variables filled, and the text part has the same
// words. Anything else is refused. Nothing here reads a database or the network.
//
// Every check is a linear scan or a regex with bounded repeats over the template's own literal text.
// No regex runs over the message's unbounded text except a match against a fixed, anchored pattern.

import {
  RESET_PASSWORD_HTML,
  SIGN_IN_CODE_HTML_NEW_DEVICE,
  SIGN_IN_CODE_HTML_NO_NEW_DEVICE,
} from './templates.js';

export interface ShapeInput {
  subject: string;
  html?: string | undefined;
  text?: string | undefined;
  /** The one envelope recipient, lower-cased. */
  recipient: string;
}

export type ShapeKind = 'staff_reset' | 'staff_device_code';

export type ShapeVerdict = { ok: true; kind: ShapeKind } | { ok: false; reason: 'shape_unknown' };

/** Ghost's set-password subject, English. Translated subjects are refused. */
export const RESET_SUBJECT = 'Reset Password';

const CODE_SUBJECT = /^(\d{6}) is your Ghost sign in verification code$/;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Removes every `open ... close` block by index search. No regex sees the message's bytes here. */
function removeBlocks(s: string, open: string, close: string): string {
  let out = '';
  let at = 0;
  for (;;) {
    const start = s.indexOf(open, at);
    if (start < 0) break;
    out += s.slice(at, start);
    const end = s.indexOf(close, start + open.length);
    if (end < 0) return out;
    at = end + close.length;
  }
  return out + s.slice(at);
}

/** Each tag becomes a space. A `<` with no `>` after it is kept as text. One pass, no regex. */
function stripTags(s: string): string {
  let out = '';
  let at = 0;
  for (;;) {
    const open = s.indexOf('<', at);
    if (open < 0) break;
    const close = s.indexOf('>', open + 1);
    if (close < 0) break;
    out += `${s.slice(at, open)} `;
    at = close + 1;
  }
  return out + s.slice(at);
}

/** The words a reader sees in the body: tags, the head, styles and comments removed. */
export function visibleWords(html: string): string[] {
  let body = removeBlocks(html, '<!--', '-->');
  body = removeBlocks(body, '<head', '</head>');
  body = removeBlocks(body, '<style', '</style>');
  body = stripTags(body).replace(/&nbsp;/g, ' ');
  return body.split(/\s+/).filter((w) => w !== '');
}

/** Words of a text part, with the brackets some converters put round links taken away. */
export function textWords(text: string): string[] {
  return text
    .replace(/[<>[\]]/g, ' ')
    .split(/\s+/)
    .filter((w) => w !== '');
}

const SITE_TITLE = '[^<>"&\\x00-\\x1f\\x7f]{1,200}';
const TOKEN_IN_BODY_OR_EMPTY = '[^<>"&\\x00-\\x1f\\x7f]{0,100}';
const ADDRESS = '[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}';

/** The filled-in variables a Ghost template may hold, given the site's own origin. */
function slotsFor(origin: string): Record<string, string> {
  const host = new URL(origin).hostname;
  return {
    siteTitle: SITE_TITLE,
    siteUrl: escapeRegExp(origin),
    siteDomain: escapeRegExp(host),
    resetUrl: `${escapeRegExp(origin)}/ghost/reset/[A-Za-z0-9_-]{1,512}/`,
    recipientEmail: ADDRESS,
    email: ADDRESS,
    token: '\\d{6}',
    device: TOKEN_IN_BODY_OR_EMPTY,
    location: TOKEN_IN_BODY_OR_EMPTY,
    time: '[A-Za-z0-9 ,:.+-]{1,40}',
    siteLogo: 'https://[^\\s"\'<>]{1,300}',
  };
}

/**
 * Builds an anchored pattern from a Ghost template. A variable's first occurrence is a named group, and
 * every later one must equal it (a backreference), so the same value is used in each place.
 */
function patternFor(template: string, slots: Record<string, string>): RegExp {
  let out = '';
  let last = 0;
  const seen = new Set<string>();
  for (const m of template.matchAll(/\{\{(\w+)\}\}/g)) {
    const name = m[1]!;
    const slot = slots[name];
    if (slot === undefined) throw new Error('template variable without a slot');
    out += escapeRegExp(template.slice(last, m.index));
    out += seen.has(name) ? `\\k<${name}>` : `(?<${name}>${slot})`;
    seen.add(name);
    last = m.index! + m[0].length;
  }
  out += escapeRegExp(template.slice(last));
  return new RegExp(`^${out}$`);
}

const cache = new Map<string, RegExp[]>();

function patternsFor(origin: string): { reset: RegExp; codes: RegExp[] } {
  const key = origin;
  let built = cache.get(key);
  if (built === undefined) {
    const slots = slotsFor(origin);
    built = [
      patternFor(RESET_PASSWORD_HTML, slots),
      patternFor(SIGN_IN_CODE_HTML_NEW_DEVICE, slots),
      patternFor(SIGN_IN_CODE_HTML_NO_NEW_DEVICE, slots),
    ];
    cache.set(key, built);
  }
  return { reset: built[0]!, codes: [built[1]!, built[2]!] };
}

function sameWords(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * The shape test. The subject must be Ghost's; the HTML must match the template with its variables; the recipient
 * must be the address the template names; and any text part must carry the same words as the HTML.
 */
export function classifyShape(input: ShapeInput, siteUrl: string): ShapeVerdict {
  const html = input.html === undefined ? '' : input.html.replace(/\r\n/g, '\n').trim();
  if (html === '') return { ok: false, reason: 'shape_unknown' };

  const { reset, codes } = patternsFor(siteUrl);
  let kind: ShapeKind;
  let match: RegExpMatchArray | null;
  let expectCode: string | undefined;

  if (input.subject === RESET_SUBJECT) {
    kind = 'staff_reset';
    match = html.match(reset);
  } else {
    const subject = CODE_SUBJECT.exec(input.subject);
    if (subject === null) return { ok: false, reason: 'shape_unknown' };
    kind = 'staff_device_code';
    expectCode = subject[1];
    match = html.match(codes[0]!) ?? html.match(codes[1]!);
  }
  if (match === null || match.groups === undefined) return { ok: false, reason: 'shape_unknown' };

  const named = match.groups;
  if (
    named.recipientEmail !== undefined &&
    named.recipientEmail.toLowerCase() !== input.recipient
  ) {
    return { ok: false, reason: 'shape_unknown' };
  }
  if (named.email !== undefined && named.email.toLowerCase() !== input.recipient) {
    return { ok: false, reason: 'shape_unknown' };
  }
  if (expectCode !== undefined && named.token !== expectCode)
    return { ok: false, reason: 'shape_unknown' };

  if (input.text !== undefined) {
    if (!sameWords(textWords(input.text), visibleWords(html)))
      return { ok: false, reason: 'shape_unknown' };
  }
  return { ok: true, kind };
}

export type RecipientVerdict =
  | { ok: true; address: string }
  | { ok: false; reason: 'recipient_not_ascii' | 'recipient_malformed' };

const NON_ASCII = /[^\x00-\x7f]/;
const ONE_ADDRESS = /^[a-z0-9._%+-]{1,64}@[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63}){1,8}$/;

/** One plain ASCII address, lower-cased. Whether it is a staff row is checked against the database by the caller. */
export function checkRecipient(raw: string): RecipientVerdict {
  if (raw.length > 320) return { ok: false, reason: 'recipient_malformed' };
  if (NON_ASCII.test(raw)) return { ok: false, reason: 'recipient_not_ascii' };
  const lower = raw.toLowerCase();
  if (!ONE_ADDRESS.test(lower)) return { ok: false, reason: 'recipient_malformed' };
  return { ok: true, address: lower };
}
