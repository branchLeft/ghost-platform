import {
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
import { SIGNED_OUT_LINKS } from './accountPage.js';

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
}

export interface SignupDeps {
  readonly ports: SignupPorts;
}

/** The form's fields: the site name, the publication's name, and the optional tagline. */
export const SIGNUP_NAME_FIELD = 'name';
export const SIGNUP_PUBLICATION_NAME_FIELD = 'publicationName';
export const SIGNUP_TAGLINE_FIELD = 'tagline';

/**
 * Every word this route renders, in one exported object the placeholder gate scans
 * (`copyRegistry.ts` lists this module). Words are unchanged; markup stays in the fragments below.
 */
export const SIGNUP_COPY = {
  SIGN_IN_REQUIRED_HEADING: 'SIGN_IN_REQUIRED_HEADING',
  SIGN_IN_REQUIRED_BODY: 'SIGN_IN_REQUIRED_BODY',
  signedOutLinks: SIGNED_OUT_LINKS,
  SIGNUP_HEADING: 'SIGNUP_HEADING',
  SIGNUP_BODY: 'SIGNUP_BODY',
  SIGNUP_NAME_LABEL: 'SIGNUP_NAME_LABEL',
  SIGNUP_PUBLICATION_NAME_LABEL: 'SIGNUP_PUBLICATION_NAME_LABEL',
  SIGNUP_TAGLINE_LABEL: 'SIGNUP_TAGLINE_LABEL',
  SIGNUP_SUBMIT: 'SIGNUP_SUBMIT',
  SIGNUP_NAME_INVALID: 'SIGNUP_NAME_INVALID',
  SIGNUP_PUBLICATION_NAME_INVALID: 'SIGNUP_PUBLICATION_NAME_INVALID',
  SIGNUP_TAGLINE_INVALID: 'SIGNUP_TAGLINE_INVALID',
  SIGNUP_NAME_UNAVAILABLE: 'SIGNUP_NAME_UNAVAILABLE',
  SIGNUP_OPEN_HEADING: 'SIGNUP_OPEN_HEADING',
  SIGNUP_OPEN_BODY: 'SIGNUP_OPEN_BODY',
  SIGNUP_ERASURE_OWED_HEADING: 'SIGNUP_ERASURE_OWED_HEADING',
  SIGNUP_ERASURE_OWED_BODY: 'SIGNUP_ERASURE_OWED_BODY',
  SIGNUP_BUSY_HEADING: 'SIGNUP_BUSY_HEADING',
  SIGNUP_BUSY_BODY: 'SIGNUP_BUSY_BODY',
  SIGNUP_RECEIVED_HEADING: 'SIGNUP_RECEIVED_HEADING',
  SIGNUP_RECEIVED_BODY: 'SIGNUP_RECEIVED_BODY',
} as const;

const C = SIGNUP_COPY;
const SIGN_IN_REQUIRED =
  `<h1>${C.SIGN_IN_REQUIRED_HEADING}</h1><p>${C.SIGN_IN_REQUIRED_BODY}</p>` + C.signedOutLinks;
const FORM =
  `<h1>${C.SIGNUP_HEADING}</h1><p>${C.SIGNUP_BODY}</p>` +
  `<form method="post" action="/signup"><label>${C.SIGNUP_NAME_LABEL} ` +
  `<input type="text" name="${SIGNUP_NAME_FIELD}" maxlength="64" required></label>` +
  `<label>${C.SIGNUP_PUBLICATION_NAME_LABEL} ` +
  `<input type="text" name="${SIGNUP_PUBLICATION_NAME_FIELD}" ` +
  `maxlength="${String(PUBLICATION_NAME_MAX)}" required></label>` +
  `<label>${C.SIGNUP_TAGLINE_LABEL} ` +
  `<input type="text" name="${SIGNUP_TAGLINE_FIELD}" maxlength="${String(TAGLINE_MAX)}">` +
  '</label>' +
  `<button type="submit">${C.SIGNUP_SUBMIT}</button></form>`;
const NAME_INVALID = `<p>${C.SIGNUP_NAME_INVALID}</p>` + FORM;
const PUBLICATION_NAME_INVALID = `<p>${C.SIGNUP_PUBLICATION_NAME_INVALID}</p>` + FORM;
const TAGLINE_INVALID = `<p>${C.SIGNUP_TAGLINE_INVALID}</p>` + FORM;
const NAME_UNAVAILABLE = `<p>${C.SIGNUP_NAME_UNAVAILABLE}</p>` + FORM;
const ALREADY_OPEN = `<h1>${C.SIGNUP_OPEN_HEADING}</h1><p>${C.SIGNUP_OPEN_BODY}</p>`;
const ERASURE_OWED = `<h1>${C.SIGNUP_ERASURE_OWED_HEADING}</h1><p>${C.SIGNUP_ERASURE_OWED_BODY}</p>`;
const BUSY = `<h1>${C.SIGNUP_BUSY_HEADING}</h1><p>${C.SIGNUP_BUSY_BODY}</p>`;
const RECEIVED = `<h1>${C.SIGNUP_RECEIVED_HEADING}</h1><p>${C.SIGNUP_RECEIVED_BODY}</p>`;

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
  try {
    await deps.ports.signUp(verifiedSubject, name, site);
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
    // They asked for their records to be erased and that is not finished: no new sign-up until then.
    if (error instanceof SignupErasureOwedError) return { status: 409, body: ERASURE_OWED };
    // The register is full of waiting sign-ups: not the visitor's fault, and not a name to try again.
    if (error instanceof SignupCapacityError) return { status: 503, body: BUSY };
    // An identity the data layer cannot use is a fault in the session, not the visitor's form.
    if (error instanceof InvalidSignupError) return { status: 401, body: SIGN_IN_REQUIRED };
    throw error;
  }
  // A repeat reads exactly as the first: the visitor learns nothing from a second try.
  return { status: 200, body: RECEIVED };
}
