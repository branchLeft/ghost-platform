import { escapeHtml } from '../shell/html.js';
import { parseProspectContact, type ProspectContact } from './provisionPage.js';

/**
 * The demo extension request form: moment 2 of the prospect's path. Structure
 * and routing only: every word is an ALL_CAPS placeholder for the owner's
 * copy, and the consent wording above all is the owner's.
 *
 * The form asks what the prospect is still evaluating, what is missing, how
 * large their audience is, whether they charge readers and when they would
 * move, then asks for consent to be contacted. The page offers a bookable call
 * and the contact address beside it, never one without the other: the offer is
 * a prompt to talk about a real instance.
 */

/**
 * The consent wording as it is shown, and as it is stored with the request.
 * It is the server's constant and never a browser field, so what is recorded
 * is what was shown. A PLACEHOLDER until the owner authorises the wording.
 */
export const EXTENSION_CONSENT_WORDING = 'Contact me about my request.';

/** The form's field names. */
export const FIELDS = {
  stillEvaluating: 'still_evaluating',
  whatIsMissing: 'what_is_missing',
  audienceSize: 'audience_size',
  chargesReaders: 'charges_readers',
  moveWhen: 'move_when',
  consent: 'consent',
} as const;

/** One choice of a list: a slug the record holds and an ALL_CAPS placeholder label. */
export interface Choice {
  readonly slug: string;
  readonly label: string;
}

/** What the form offers; the page and the record must agree on the slugs. */
export interface ExtensionChoices {
  readonly audienceSizes: readonly Choice[];
  readonly moveWhen: readonly Choice[];
}

/** The answers read from a posted form, in the shape the data layer takes. */
export interface ExtensionAnswers {
  readonly stillEvaluating: string;
  readonly whatIsMissing: string | undefined;
  readonly audienceSize: string;
  readonly chargesReaders: boolean;
  readonly moveWhen: string;
  readonly consent: boolean;
}

export type ExtensionFormResult =
  | { readonly ok: true; readonly answers: ExtensionAnswers }
  | { readonly ok: false; readonly field: keyof typeof FIELDS };

type Posted = Readonly<Record<string, string | undefined>>;

/**
 * Reads a posted form. Consent is looked at first, and only the value `yes`
 * is consent: a missing box, an empty one or any other value is not, and the
 * result names `consent` whatever else is wrong with the form.
 */
export function parseExtensionForm(posted: Posted): ExtensionFormResult {
  if (posted[FIELDS.consent] !== 'yes') return { ok: false, field: 'consent' };
  const charges = posted[FIELDS.chargesReaders];
  if (charges !== 'yes' && charges !== 'no') return { ok: false, field: 'chargesReaders' };
  const evaluating = posted[FIELDS.stillEvaluating];
  if (evaluating === undefined || evaluating.trim() === '') {
    return { ok: false, field: 'stillEvaluating' };
  }
  const missing = posted[FIELDS.whatIsMissing];
  return {
    ok: true,
    answers: {
      stillEvaluating: evaluating,
      whatIsMissing: missing === undefined || missing.trim() === '' ? undefined : missing,
      audienceSize: posted[FIELDS.audienceSize] ?? '',
      chargesReaders: charges === 'yes',
      moveWhen: posted[FIELDS.moveWhen] ?? '',
      consent: true,
    },
  };
}

function options(choices: readonly Choice[]): string {
  return choices
    .map(
      (choice) => `<option value="${escapeHtml(choice.slug)}">${escapeHtml(choice.label)}</option>`
    )
    .join('');
}

/** The contact block: the bookable call and the address together. */
export function renderContactBlock(contact: ProspectContact): string {
  const checked = parseProspectContact(contact);
  return (
    `<p>Prefer to talk? <a href="${escapeHtml(checked.bookingUrl)}">` +
    'Book a call</a></p>' +
    `<p>Or write to us at <a href="mailto:${escapeHtml(checked.address)}">` +
    `${escapeHtml(checked.address)}</a></p>`
  );
}

/**
 * The extension request form. `refused` names a field the last submission was
 * refused for; the page says so with a placeholder and shows no value back.
 */
export function renderExtensionForm(
  contact: ProspectContact,
  choices: ExtensionChoices,
  refused?: keyof typeof FIELDS
): string {
  const refusal =
    refused === undefined
      ? ''
      : refused === 'consent'
        ? '<p role="alert">Tick the box to say we may contact you.</p>'
        : '<p role="alert">Check the answers marked and send again.</p>';
  return (
    '<h1>Ask for more time.</h1><p>You can ask for more time on your trial once. Tell us where things stand.</p>' +
    refusal +
    '<form method="post" action="/extension">' +
    `<label>What are you still evaluating? <textarea name="${FIELDS.stillEvaluating}" required maxlength="500"></textarea></label>` +
    `<label>What is missing? <textarea name="${FIELDS.whatIsMissing}" maxlength="500"></textarea></label>` +
    `<label>How large is your audience? <select name="${FIELDS.audienceSize}" required>${options(choices.audienceSizes)}</select></label>` +
    `<fieldset><legend>Do you charge your readers?</legend>` +
    `<label><input type="radio" name="${FIELDS.chargesReaders}" value="yes" required> Yes</label>` +
    `<label><input type="radio" name="${FIELDS.chargesReaders}" value="no"> No</label></fieldset>` +
    `<label>When would you move, or start? <select name="${FIELDS.moveWhen}" required>${options(choices.moveWhen)}</select></label>` +
    `<label><input type="checkbox" name="${FIELDS.consent}" value="yes"> ${escapeHtml(EXTENSION_CONSENT_WORDING)}</label>` +
    '<button type="submit">Send my request</button></form>' +
    renderContactBlock(contact)
  );
}

/** The page after an extension was granted. */
export function renderExtensionGranted(contact: ProspectContact): string {
  return (
    '<h1>Your trial has more time.</h1><p>Your new end date is on your trial page.</p>' + renderContactBlock(contact)
  );
}

/** The page when the request is recorded: the extension is given on the worker's next pass. */
export function renderExtensionRequested(contact: ProspectContact): string {
  return (
    '<h1>We have your request.</h1><p>You do not need to send it again.</p>' +
    renderContactBlock(contact)
  );
}

/** The page when no extension was given and nothing was recorded (the demo is not running, or it is spent). */
export function renderExtensionNotGiven(contact: ProspectContact): string {
  return (
    '<h1>We cannot give you more time on this trial.</h1><p>Write to us if you have a question.</p>' +
    renderContactBlock(contact)
  );
}

/** The page when this demo already has an extension request. */
export function renderExtensionAlreadyAsked(contact: ProspectContact): string {
  return (
    '<h1>You have already asked for more time.</h1><p>There is nothing more to do here.</p>' + renderContactBlock(contact)
  );
}

/** The page when the signed-in address has no demo to extend. */
export function renderNoDemo(contact: ProspectContact): string {
  return (
    '<h1>There is no trial to extend on this log-in.</h1><p>Check that you are signed in with the email address you used for your trial.</p>' + renderContactBlock(contact)
  );
}
