import {
  BYLINE_MAX,
  InvalidSignupError,
  InvalidSiteWordsError,
  InvalidTenantNameError,
  PUBLICATION_NAME_MAX,
  SignupAlreadyOpenError,
  SignupCapacityError,
  SignupErasureOwedError,
  TAGLINE_MAX,
  TenantNameLookalikeError,
  TenantNameReservedError,
  TenantNameTakenError,
  type SignupOutcome,
  type SiteWordsInput,
} from 'ghost-platform-portal-data/prospect';
import { SIGN_IN_REQUIRED } from './accountPage.js';
import { SOCIAL_LINKS } from './socialLinks.js';
import type { Counted, TooMany } from './requestLimit.js';
import { escapeHtml } from '../shell/html.js';
import { ALPHA_REFUSAL_SENTENCE, mayUpgradeDuringAlpha } from '../shell/alphaOwner.js';

/** The note a person reads before they start: their trial is not backed up. Owner's words. */
export const TRIAL_NOT_BACKED_UP_NOTE =
  '<p class="note">Your trial site is not backed up. Keep a copy of anything you write on it.</p>';
/** The words before the problem address. Owner's words. */
export const PROBLEM_REPORT_LEAD = 'If something goes wrong, email us at';

/**
 * The front door's sign-up route: `GET /signup` shows the form and `POST /signup`
 * records the signed-in visitor's sign-up and reserves the site name they chose.
 * A visitor sends three things: that name, the publication's own name, and a
 * tagline if they want one. The subject comes from the session, and the port
 * takes those values and nothing else, so no field of the form
 * can set a place, a tier, a limit or an identity organisation: any other field a
 * request carries is not read. A name that is taken, reserved, or too like one
 * that is held is answered with the same page, so the page tells a visitor
 * nothing of who holds what.
 *
 * Signed out is 401 before anything is read.
 */
export interface SignupPorts {
  /** Records the sign-up under the session's subject; the data layer holds every rule. */
  signUp(
    verifiedSubject: string,
    name: string,
    site: SiteWordsInput,
    verifiedAddress: string
  ): Promise<SignupOutcome>;
}

export interface SignupRequest {
  readonly method: string;
  /** The identity service's subject; undefined when nobody is signed in. */
  readonly verifiedSubject: string | undefined;
  /** The address the identity service verified; undefined when nobody is signed in. */
  readonly verifiedAddress: string | undefined;
  /** The posted form fields, for a POST. Only the form's own three are read. */
  readonly fields: Readonly<Record<string, string | undefined>>;
}

export interface SignupResponse {
  readonly status: number;
  /** Already-escaped markup. */
  readonly body: string;
  /** With a 429: when to come back. */
  readonly retryAfterSeconds?: number;
}

export interface SignupDeps {
  readonly ports: SignupPorts;
  /** Counts this sign-up, or says it is one too many for its email domain or its sender. */
  readonly limit: (address: string) => Counted | TooMany;
  /** Where a person reports a problem, from `FRONTDOOR_PROBLEM_EMAIL`; undefined leaves the line out. */
  readonly problemEmail?: string | undefined;
  /** During the alpha, the owner's subject and verified address: only they may sign up with no trial. */
  readonly alphaOwnerSubject?: string;
  readonly alphaOwnerAddress?: string;
}

/** The form's fields: the site name, the publication's name, the optional byline and tagline. */
export const SIGNUP_NAME_FIELD = 'name';
export const SIGNUP_PUBLICATION_NAME_FIELD = 'publicationName';
export const SIGNUP_BYLINE_FIELD = 'byline';
export const SIGNUP_TAGLINE_FIELD = 'tagline';

type SignupField =
  | typeof SIGNUP_NAME_FIELD
  | typeof SIGNUP_PUBLICATION_NAME_FIELD
  | typeof SIGNUP_BYLINE_FIELD
  | typeof SIGNUP_TAGLINE_FIELD;

/** The form, with why the last try was refused beside the box it was refused for. */
function form(problemEmail: string | undefined, refused?: SignupField, reason = ''): string {
  const input = (field: SignupField, label: string, attributes: string): string =>
    (field === refused ? `<p class="required" role="alert" id="refused">${reason}</p>` : '') +
    `<label>${label} <input type="text" name="${field}" ${attributes}` +
    `${field === refused ? ' aria-invalid="true" aria-describedby="refused"' : ''}></label>`;
  // The note and the problem line come before any input, so a person reads them before they start.
  const problem =
    problemEmail === undefined
      ? ''
      : `<p>${PROBLEM_REPORT_LEAD} <a href="mailto:${escapeHtml(problemEmail)}">${escapeHtml(problemEmail)}</a></p>`;
  return (
    '<h1>Name your site.</h1><p>This becomes your address, name.sites.publicpress.co.uk, until you bring your own domain. ' +
    'Use 3 to 26 letters, numbers and single hyphens, starting with a letter.</p>' +
    TRIAL_NOT_BACKED_UP_NOTE +
    problem +
    '<form method="post" action="/signup">' +
    input(SIGNUP_NAME_FIELD, 'Site name', 'maxlength="64" required') +
    input(
      SIGNUP_PUBLICATION_NAME_FIELD,
      "Your publication's name",
      `maxlength="${String(PUBLICATION_NAME_MAX)}" required`
    ) +
    input(SIGNUP_BYLINE_FIELD, 'Your byline', `maxlength="${String(BYLINE_MAX)}"`) +
    input(
      SIGNUP_TAGLINE_FIELD,
      'A line that says what it is about, if you have one',
      `maxlength="${String(TAGLINE_MAX)}"`
    ) +
    '<button type="submit">Reserve this name</button></form>'
  );
}
const NAME_INVALID_REASON =
  "That name won't work. Use 3 to 26 letters, numbers and single hyphens, starting with a letter " +
  'and ending with a letter or a number.';
const PUBLICATION_NAME_INVALID_REASON = `Your publication needs a name of ${String(PUBLICATION_NAME_MAX)} characters or fewer.`;
const TAGLINE_INVALID_REASON = 'That line is too long. Shorten it, or leave it out.';
// Owner's words (workspace#3806, decision prose-w2, 31 Dec 2026); also in test/fixtures/approvedPageWords.json.
const BYLINE_INVALID_REASON = 'That byline is too long. Shorten it, or leave it out.';
const NAME_UNAVAILABLE_REASON = 'That name is not available. Try another.';
const ALREADY_OPEN =
  '<h1>You have already signed up.</h1><p>Your sign-up is with us and your name is held. There is nothing more to do here.</p>';
const ERASURE_OWED =
  '<h1>You asked us to erase your data.</h1>' +
  '<p>We have not finished yet. Until we have, you cannot sign up again with this log-in.</p>';
const BUSY =
  "<h1>We can't take new sign-ups right now.</h1>" +
  "<p>While we're delighted that so many people are interested, we can't keep up with demand right now. " +
  "We're doing our best to scale at pace. Please come back soon, and follow " +
  'the <a href="https://blog.branchleft.co.uk/">branchLeft blog</a> and our socials for updates.</p>' +
  SOCIAL_LINKS;
const ALPHA_OWNER_ONLY = `<p>${ALPHA_REFUSAL_SENTENCE}</p>`;
const RECEIVED =
  '<h1>Thank you. Your name is reserved.</h1><p>We will email you an invoice to pay by bank transfer. Once it is paid and we have approved your sign-up, we make your site. We hold the name for 30 days.</p>';

export async function handleSignup(
  request: SignupRequest,
  deps: SignupDeps
): Promise<SignupResponse> {
  const { verifiedSubject, verifiedAddress } = request;
  if (verifiedSubject === undefined || verifiedAddress === undefined) {
    return { status: 401, body: SIGN_IN_REQUIRED };
  }
  // Server-side and first: during the alpha a sign-up with no trial is the alpha owner's only.
  const owner = { subject: deps.alphaOwnerSubject, address: deps.alphaOwnerAddress };
  if (!mayUpgradeDuringAlpha(owner, { subject: verifiedSubject, address: verifiedAddress })) {
    return { status: 403, body: ALPHA_OWNER_ONLY };
  }
  const problemEmail = deps.problemEmail;
  if (request.method === 'GET') return { status: 200, body: form(problemEmail) };
  if (request.method !== 'POST') return { status: 405, body: '' };

  const name = request.fields[SIGNUP_NAME_FIELD];
  if (typeof name !== 'string' || name === '') {
    return { status: 422, body: form(problemEmail, SIGNUP_NAME_FIELD, NAME_INVALID_REASON) };
  }
  // A missing publication name goes on as empty, which the data layer refuses.
  const site: SiteWordsInput = {
    publicationName: request.fields[SIGNUP_PUBLICATION_NAME_FIELD] ?? '',
    byline: request.fields[SIGNUP_BYLINE_FIELD],
    tagline: request.fields[SIGNUP_TAGLINE_FIELD],
  };
  const counted = deps.limit(verifiedAddress);
  if ('retryAfterSeconds' in counted) return { status: 429, body: '', ...counted };
  let created = false;
  try {
    const outcome = await deps.ports.signUp(verifiedSubject, name, site, verifiedAddress);
    created = outcome === 'created';
  } catch (error) {
    if (error instanceof InvalidTenantNameError) {
      return { status: 422, body: form(problemEmail, SIGNUP_NAME_FIELD, NAME_INVALID_REASON) };
    }
    if (error instanceof InvalidSiteWordsError) {
      if (error.field === 'publicationName') {
        return {
          status: 422,
          body: form(problemEmail, SIGNUP_PUBLICATION_NAME_FIELD, PUBLICATION_NAME_INVALID_REASON),
        };
      }
      if (error.field === 'byline') {
        return {
          status: 422,
          body: form(problemEmail, SIGNUP_BYLINE_FIELD, BYLINE_INVALID_REASON),
        };
      }
      return {
        status: 422,
        body: form(problemEmail, SIGNUP_TAGLINE_FIELD, TAGLINE_INVALID_REASON),
      };
    }
    if (
      error instanceof TenantNameTakenError ||
      error instanceof TenantNameReservedError ||
      error instanceof TenantNameLookalikeError
    ) {
      return {
        status: 409,
        body: form(problemEmail, SIGNUP_NAME_FIELD, NAME_UNAVAILABLE_REASON),
      };
    }
    if (error instanceof SignupAlreadyOpenError) return { status: 409, body: ALREADY_OPEN };
    // They asked for their records to be erased and that is not finished: no new sign-up until then.
    if (error instanceof SignupErasureOwedError) return { status: 409, body: ERASURE_OWED };
    // The register is full of waiting sign-ups: not the visitor's fault, and not a name to try again.
    if (error instanceof SignupCapacityError) return { status: 503, body: BUSY };
    // An identity the data layer cannot use is a fault in the session, not the visitor's form.
    if (error instanceof InvalidSignupError) return { status: 401, body: SIGN_IN_REQUIRED };
    throw error;
  } finally {
    if (!created) counted.giveBack();
  }
  // A repeat reads exactly as the first: the visitor learns nothing from a second try.
  return { status: 200, body: RECEIVED };
}
