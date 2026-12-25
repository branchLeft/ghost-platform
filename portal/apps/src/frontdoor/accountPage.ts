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

/** The words the account form renders. The placeholder gate scans this object. */
export const ACCOUNT_COPY = {
  heading: 'ACCOUNT_HEADING',
  body: 'ACCOUNT_BODY',
  requiredLegend: 'REQUIRED_LEGEND',
  submit: 'ACCOUNT_SUBMIT',
  signInLink: 'SIGN_IN_LINK',
  labels: {
    address: 'ACCOUNT_ADDRESS_LABEL',
    givenName: 'ACCOUNT_GIVEN_NAME_LABEL',
    familyName: 'ACCOUNT_FAMILY_NAME_LABEL',
  },
  refused: {
    address: 'ACCOUNT_ADDRESS_REFUSED',
    givenName: 'ACCOUNT_GIVEN_NAME_REFUSED',
    familyName: 'ACCOUNT_FAMILY_NAME_REFUSED',
  },
} as const;

const STAR = ' <span class="required" aria-hidden="true">*</span>';

/**
 * The form, holding what was typed. `refused` names the field the last try was
 * refused for.
 */
export function renderAccountForm(typed: AccountRequestInput = {}, refused?: Field): string {
  const input = (field: Field, attributes: string): string =>
    (field === refused ? `<p role="alert" id="refused">${ACCOUNT_COPY.refused[field]}</p>` : '') +
    `<p><label>${ACCOUNT_COPY.labels[field]}${STAR} <input name="${ACCOUNT_FIELDS[field]}" ${attributes} required ` +
    `value="${escapeHtml(typed[field] ?? '')}"` +
    `${field === refused ? ' aria-invalid="true" aria-describedby="refused"' : ''}></label></p>`;
  return (
    `<h1>${ACCOUNT_COPY.heading}</h1><p>${ACCOUNT_COPY.body}</p>` +
    `<p><span class="required">*</span> ${ACCOUNT_COPY.requiredLegend}</p>` +
    '<form method="post" action="/account">' +
    input('address', 'type="email" autocomplete="email" maxlength="254"') +
    input('givenName', 'autocomplete="given-name" maxlength="100"') +
    input('familyName', 'autocomplete="family-name" maxlength="100"') +
    `<button type="submit">${ACCOUNT_COPY.submit}</button></form>` +
    `<p><a href="/login">${ACCOUNT_COPY.signInLink}</a></p>`
  );
}

/**
 * The one answer to every well-formed request: an address that was taken, one that
 * was not, and one that already has an account. The words must be true of all three.
 */
export const ACCOUNT_RECEIVED =
  '<h1>ACCOUNT_RECEIVED_HEADING</h1><p>ACCOUNT_RECEIVED_BODY</p>' +
  '<p><a href="/login">SIGN_IN_LINK</a></p>';

/** The two ways on from a page that needs a sign-in. */
export const SIGNED_OUT_LINKS =
  '<p><a href="/login">SIGN_IN_LINK</a></p><p><a href="/account">ACCOUNT_LINK</a></p>';
