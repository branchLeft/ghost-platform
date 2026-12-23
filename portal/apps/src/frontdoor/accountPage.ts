import type { AccountRequestInput } from 'ghost-platform-portal-data/prospect';
import { escapeHtml } from '../shell/html.js';

/**
 * The page where someone with no account asks for one. Every word is an ALL_CAPS
 * placeholder for the owner's copy.
 */

/** The form's field names. */
export const ACCOUNT_FIELDS = {
  address: 'address',
  givenName: 'given_name',
  familyName: 'family_name',
} as const;

type Field = keyof typeof ACCOUNT_FIELDS;

const STAR = ' <span class="required" aria-hidden="true">*</span>';

/**
 * The form, holding what was typed. `refused` names the field the last try was
 * refused for.
 */
export function renderAccountForm(typed: AccountRequestInput = {}, refused?: Field): string {
  const input = (field: Field, label: string, attributes: string): string =>
    (field === refused ? `<p role="alert" id="refused">${label}_REFUSED</p>` : '') +
    `<p><label>${label}_LABEL${STAR} <input name="${ACCOUNT_FIELDS[field]}" ${attributes} required ` +
    `value="${escapeHtml(typed[field] ?? '')}"` +
    `${field === refused ? ' aria-invalid="true" aria-describedby="refused"' : ''}></label></p>`;
  return (
    '<h1>ACCOUNT_HEADING</h1><p>ACCOUNT_BODY</p>' +
    '<p><span class="required">*</span> REQUIRED_LEGEND</p>' +
    '<form method="post" action="/account">' +
    input('address', 'ACCOUNT_ADDRESS', 'type="email" autocomplete="email" maxlength="254"') +
    input('givenName', 'ACCOUNT_GIVEN_NAME', 'autocomplete="given-name" maxlength="100"') +
    input('familyName', 'ACCOUNT_FAMILY_NAME', 'autocomplete="family-name" maxlength="100"') +
    '<button type="submit">ACCOUNT_SUBMIT</button></form>' +
    '<p><a href="/login">SIGN_IN_LINK</a></p>'
  );
}

/**
 * The one answer to every well-formed request: an address that was taken, one that
 * was not, and one that already has an account. The words must be true of all three.
 */
export const ACCOUNT_RECEIVED =
  '<h1>ACCOUNT_RECEIVED_HEADING</h1><p>ACCOUNT_RECEIVED_BODY</p>' +
  '<p><a href="/login">SIGN_IN_LINK</a></p>';

/** The two ways on from a page that needs a log-in. */
export const SIGNED_OUT_LINKS =
  '<p><a href="/login">Log in</a></p><p><a href="/account">Make a log-in</a></p>';

/** What a signed-out visitor sees where a log-in is needed. */
export const SIGN_IN_REQUIRED =
  '<h1>Log in first.</h1>' +
  "<p>You need a PublicPress log-in to see this page. If you don't have one yet, you can make one.</p>" +
  SIGNED_OUT_LINKS;
