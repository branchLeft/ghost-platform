import type { AccountRequestInput } from 'ghost-platform-portal-data/prospect';
import { escapeHtml } from '../shell/html.js';
import { LEGEND, STAR } from './demoRequestPage.js';

/**
 * The page where someone with no account asks for one. A word in ALL_CAPS is a
 * placeholder for the owner's copy.
 */

/** The form's field names. */
export const ACCOUNT_FIELDS = {
  address: 'address',
  givenName: 'given_name',
  familyName: 'family_name',
} as const;

type Field = keyof typeof ACCOUNT_FIELDS;

/** What each box is called, and what the page says when it is refused. */
const TEXTS: Readonly<Record<Field, readonly [label: string, refused: string]>> = {
  address: [
    'Email address',
    "That isn't an email address we can write to. Check it and try again.",
  ],
  givenName: ['First name', 'ACCOUNT_GIVEN_NAME_REFUSED'],
  familyName: ['Last name', 'ACCOUNT_FAMILY_NAME_REFUSED'],
};

/**
 * The form, holding what was typed. `refused` names the field the last try was
 * refused for.
 */
export function renderAccountForm(typed: AccountRequestInput = {}, refused?: Field): string {
  const input = (field: Field, attributes: string): string =>
    (field === refused ? `<p role="alert" id="refused">${TEXTS[field][1]}</p>` : '') +
    `<p><label>${TEXTS[field][0]}${STAR} <input name="${ACCOUNT_FIELDS[field]}" ${attributes} required ` +
    `value="${escapeHtml(typed[field] ?? '')}"` +
    `${field === refused ? ' aria-invalid="true" aria-describedby="refused"' : ''}></label></p>`;
  return (
    '<h1>Make your log-in.</h1><p>You log in with your email address. We send a link to it, and you choose a password from there.</p>' +
    LEGEND +
    '<form method="post" action="/account">' +
    input('address', 'type="email" autocomplete="email" maxlength="254"') +
    input('givenName', 'autocomplete="given-name" maxlength="100"') +
    input('familyName', 'autocomplete="family-name" maxlength="100"') +
    '<button type="submit">Make my log-in</button></form>' +
    '<p><a href="/login">I have a log-in</a></p>'
  );
}

/**
 * The one answer to every well-formed request: an address that was taken, one that
 * was not, and one that already has an account. The words must be true of all three.
 */
export const ACCOUNT_RECEIVED =
  '<h1>Check your email.</h1><p>If we can write to that address, an email with a link is on its way. Open it to carry on.</p>' +
  '<p><a href="/account">Correct the address</a></p>';

/** The two ways on from a page that needs a log-in. */
export const SIGNED_OUT_LINKS =
  '<p><a href="/login">Log in</a></p><p><a href="/account">Make a log-in</a></p>';

/** What a signed-out visitor sees where a log-in is needed. */
export const SIGN_IN_REQUIRED =
  '<h1>Log in first.</h1>' +
  "<p>You need a PublicPress log-in to see this page. If you don't have one yet, you can make one.</p>" +
  SIGNED_OUT_LINKS;
