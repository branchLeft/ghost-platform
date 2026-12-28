import {
  InvalidSignupError,
  InvalidSiteWordsError,
  InvalidTenantNameError,
  PUBLICATION_NAME_MAX,
  SignupAlreadyOpenError,
  SignupCapacityError,
  TAGLINE_MAX,
  TenantNameLookalikeError,
  TenantNameReservedError,
  TenantNameTakenError,
  type SignupOutcome,
  type SiteWordsInput,
} from 'ghost-platform-portal-data/prospect';
import { SIGNED_OUT_LINKS } from './accountPage.js';
import type { CountedSignup, TooMany } from './requestLimit.js';

/**
 * The front door's sign-up route: `GET /signup` shows the form and `POST /signup`
 * records the signed-in visitor's sign-up and reserves the site name they chose.
 * A visitor sends three things: that name, the publication's own name, and a
 * tagline if they want one. The subject comes from the session, and the port
 * takes those values and nothing else, so no field of the form
 * can set a place, a tier, a limit or an identity organisation: any other field a
 * request carries is not read. A name that is taken, reserved, or too like one
 * that is held is answered with the same page, so the page tells a visitor
 * nothing of who holds what. Every word is an ALL_CAPS placeholder for the
 * owner's copy.
 *
 * Signed out is 401 before anything is read.
 */
export interface SignupPorts {
  /** Records the sign-up under the session's subject; the data layer holds every rule. */
  signUp(verifiedSubject: string, name: string, site: SiteWordsInput): Promise<SignupOutcome>;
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
  readonly limit: (address: string) => CountedSignup | TooMany;
}

/** The form's fields: the site name, the publication's name, and the optional tagline. */
export const SIGNUP_NAME_FIELD = 'name';
export const SIGNUP_PUBLICATION_NAME_FIELD = 'publicationName';
export const SIGNUP_TAGLINE_FIELD = 'tagline';

const SIGN_IN_REQUIRED =
  '<h1>SIGN_IN_REQUIRED_HEADING</h1><p>SIGN_IN_REQUIRED_BODY</p>' + SIGNED_OUT_LINKS;
const FORM =
  '<h1>SIGNUP_HEADING</h1><p>SIGNUP_BODY</p>' +
  `<form method="post" action="/signup"><label>SIGNUP_NAME_LABEL ` +
  `<input type="text" name="${SIGNUP_NAME_FIELD}" maxlength="64" required></label>` +
  '<label>SIGNUP_PUBLICATION_NAME_LABEL ' +
  `<input type="text" name="${SIGNUP_PUBLICATION_NAME_FIELD}" ` +
  `maxlength="${String(PUBLICATION_NAME_MAX)}" required></label>` +
  '<label>SIGNUP_TAGLINE_LABEL ' +
  `<input type="text" name="${SIGNUP_TAGLINE_FIELD}" maxlength="${String(TAGLINE_MAX)}">` +
  '</label>' +
  '<button type="submit">SIGNUP_SUBMIT</button></form>';
const NAME_INVALID = '<p>SIGNUP_NAME_INVALID</p>' + FORM;
const PUBLICATION_NAME_INVALID = '<p>SIGNUP_PUBLICATION_NAME_INVALID</p>' + FORM;
const TAGLINE_INVALID = '<p>SIGNUP_TAGLINE_INVALID</p>' + FORM;
const NAME_UNAVAILABLE = '<p>SIGNUP_NAME_UNAVAILABLE</p>' + FORM;
const ALREADY_OPEN = '<h1>SIGNUP_OPEN_HEADING</h1><p>SIGNUP_OPEN_BODY</p>';
const BUSY = '<h1>SIGNUP_BUSY_HEADING</h1><p>SIGNUP_BUSY_BODY</p>';
const RECEIVED = '<h1>SIGNUP_RECEIVED_HEADING</h1><p>SIGNUP_RECEIVED_BODY</p>';

export async function handleSignup(
  request: SignupRequest,
  deps: SignupDeps
): Promise<SignupResponse> {
  const { verifiedSubject, verifiedAddress } = request;
  if (verifiedSubject === undefined || verifiedAddress === undefined) {
    return { status: 401, body: SIGN_IN_REQUIRED };
  }
  if (request.method === 'GET') return { status: 200, body: FORM };
  if (request.method !== 'POST') return { status: 405, body: '' };

  const name = request.fields[SIGNUP_NAME_FIELD];
  if (typeof name !== 'string' || name === '') return { status: 422, body: NAME_INVALID };
  // A missing publication name goes on as empty, which the data layer refuses.
  const site: SiteWordsInput = {
    publicationName: request.fields[SIGNUP_PUBLICATION_NAME_FIELD] ?? '',
    tagline: request.fields[SIGNUP_TAGLINE_FIELD],
  };
  const counted = deps.limit(verifiedAddress);
  if ('retryAfterSeconds' in counted) return { status: 429, body: '', ...counted };
  let created = false;
  try {
    const outcome = await deps.ports.signUp(verifiedSubject, name, site);
    created = outcome === 'created';
  } catch (error) {
    if (error instanceof InvalidTenantNameError) return { status: 422, body: NAME_INVALID };
    if (error instanceof InvalidSiteWordsError) {
      const body = error.field === 'tagline' ? TAGLINE_INVALID : PUBLICATION_NAME_INVALID;
      return { status: 422, body };
    }
    if (
      error instanceof TenantNameTakenError ||
      error instanceof TenantNameReservedError ||
      error instanceof TenantNameLookalikeError
    ) {
      return { status: 409, body: NAME_UNAVAILABLE };
    }
    if (error instanceof SignupAlreadyOpenError) return { status: 409, body: ALREADY_OPEN };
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
