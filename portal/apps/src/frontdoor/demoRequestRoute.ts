import {
  DemoRequestExistsError,
  InvalidDemoRequestError,
  type DemoRequestInput,
} from 'ghost-platform-portal-data/prospect';
import { checkLogo, LogoRefusedError, type LogoCheckOptions } from './logoCheck.js';
import { SIGNED_OUT_LINKS } from './accountPage.js';
import {
  DEMO_CONSENT_WORDING,
  DEMO_EXPLAINER_WORDING,
  DEMO_FIELDS,
  parseDemoRequestForm,
  renderDemoRequestForm,
  type DemoRequestChoices,
} from './demoRequestPage.js';

/**
 * The front door's demo request route: `GET` shows the form and `POST` records
 * the request for the signed-in address. The record is written only after the
 * logo, when one is posted, has been checked by the safety service; a refused
 * logo is answered 422 before the port is called, so it leaves no row. The
 * port is the data layer's `ProspectDb.submit`, which holds the table's rules
 * and the database's clock: this module takes no time from a caller.
 *
 * Signed out is 401 before anything is read. The session supplies the verified
 * subject and address; the form's fields never supply them.
 */
export interface DemoRequestPorts {
  submit(input: DemoRequestInput): Promise<{ demoId: string }>;
}

export interface DemoRequestRequest {
  readonly method: string;
  /** The identity service's subject; undefined when nobody is signed in. */
  readonly verifiedSubject: string | undefined;
  /** The address the identity service verified; undefined when nobody is signed in. */
  readonly verifiedAddress: string | undefined;
  /** The posted form fields, for a POST. */
  readonly fields: Readonly<Record<string, string | undefined>>;
}

export interface DemoRequestResponse {
  readonly status: number;
  /** Already-escaped markup. */
  readonly body: string;
}

export interface DemoRequestDeps {
  readonly ports: DemoRequestPorts;
  readonly choices: DemoRequestChoices;
  readonly logo: LogoCheckOptions;
}

const SIGN_IN_REQUIRED =
  '<h1>SIGN_IN_REQUIRED_HEADING</h1><p>SIGN_IN_REQUIRED_BODY</p>' + SIGNED_OUT_LINKS;
const REQUEST_RECEIVED = '<h1>DEMO_REQUEST_RECEIVED_HEADING</h1><p>DEMO_REQUEST_RECEIVED_BODY</p>';
const REQUEST_EXISTS = '<h1>DEMO_REQUEST_EXISTS_HEADING</h1><p>DEMO_REQUEST_EXISTS_BODY</p>';

export async function handleDemoRequest(
  request: DemoRequestRequest,
  deps: DemoRequestDeps
): Promise<DemoRequestResponse> {
  const { verifiedSubject, verifiedAddress } = request;
  if (verifiedSubject === undefined || verifiedAddress === undefined) {
    return { status: 401, body: SIGN_IN_REQUIRED };
  }
  if (request.method === 'GET') {
    return { status: 200, body: renderDemoRequestForm(deps.choices) };
  }
  if (request.method !== 'POST') return { status: 405, body: '' };

  const parsed = parseDemoRequestForm(request.fields);
  if (!parsed.ok) {
    return { status: 422, body: renderDemoRequestForm(deps.choices, parsed.field) };
  }
  const { answers } = parsed;
  // The logo is refused before any row is written: a refusal here never reaches the port.
  let logoHash: string | undefined;
  if (answers.logo !== undefined) {
    try {
      logoHash = await checkLogo(answers.logo, deps.logo);
    } catch (error) {
      if (error instanceof LogoRefusedError) {
        return { status: 422, body: renderDemoRequestForm(deps.choices, DEMO_FIELDS.logo) };
      }
      throw error;
    }
  }
  try {
    await deps.ports.submit({
      verifiedSubject,
      verifiedAddress,
      publicationName: answers.publicationName,
      description: answers.description,
      accentColour: answers.accentColour,
      theme: answers.theme,
      font: answers.font,
      newToGhost: answers.newToGhost,
      importSource: answers.importSource,
      outletType: answers.outletType,
      ...(logoHash === undefined ? {} : { logoHash }),
      consentWording: DEMO_CONSENT_WORDING,
      explainerWording: DEMO_EXPLAINER_WORDING,
    });
  } catch (error) {
    if (error instanceof InvalidDemoRequestError) {
      const known = (Object.values(DEMO_FIELDS) as string[]).includes(error.field);
      return {
        status: 422,
        body: renderDemoRequestForm(
          deps.choices,
          known ? error.field : DEMO_FIELDS.publicationName
        ),
      };
    }
    if (error instanceof DemoRequestExistsError) return { status: 409, body: REQUEST_EXISTS };
    throw error;
  }
  return { status: 200, body: REQUEST_RECEIVED };
}
