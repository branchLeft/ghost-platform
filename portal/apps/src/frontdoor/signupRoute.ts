import {
  InvalidSignupError,
  InvalidTenantNameError,
  SignupAlreadyOpenError,
  SignupCapacityError,
  TenantNameLookalikeError,
  TenantNameReservedError,
  TenantNameTakenError,
  type SignupOutcome,
} from 'ghost-platform-portal-data/prospect';

/**
 * The front door's sign-up route: `GET /signup` shows the form and `POST /signup`
 * records the signed-in visitor's sign-up and reserves the site name they chose.
 * The one thing a visitor sends is the name. The subject comes from the session,
 * and the port takes those two values and nothing else, so no field of the form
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
  signUp(verifiedSubject: string, name: string): Promise<SignupOutcome>;
}

export interface SignupRequest {
  readonly method: string;
  /** The identity service's subject; undefined when nobody is signed in. */
  readonly verifiedSubject: string | undefined;
  /** The address the identity service verified; undefined when nobody is signed in. */
  readonly verifiedAddress: string | undefined;
  /** The posted form fields, for a POST. Only `name` is read. */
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

/** The form's one field. */
export const SIGNUP_NAME_FIELD = 'name';

const SIGN_IN_REQUIRED = '<h1>SIGN_IN_REQUIRED_HEADING</h1><p>SIGN_IN_REQUIRED_BODY</p>';
const FORM =
  '<h1>SIGNUP_HEADING</h1><p>SIGNUP_BODY</p>' +
  `<form method="post" action="/signup"><label>SIGNUP_NAME_LABEL ` +
  `<input type="text" name="${SIGNUP_NAME_FIELD}" maxlength="64" required></label>` +
  '<button type="submit">SIGNUP_SUBMIT</button></form>';
const NAME_INVALID = '<p>SIGNUP_NAME_INVALID</p>' + FORM;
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
  try {
    await deps.ports.signUp(verifiedSubject, name);
  } catch (error) {
    if (error instanceof InvalidTenantNameError) return { status: 422, body: NAME_INVALID };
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
  }
  // A repeat reads exactly as the first: the visitor learns nothing from a second try.
  return { status: 200, body: RECEIVED };
}
