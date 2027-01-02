import {
  DemoExtensionExistsError,
  ExtensionRefusedError,
  InvalidDemoExtensionError,
  NoDemoToExtendError,
  type DemoExtensionInput,
} from 'ghost-platform-portal-data/prospect';
import type { ProspectContact } from './provisionPage.js';
import {
  EXTENSION_CONSENT_WORDING,
  FIELDS,
  parseExtensionForm,
  renderExtensionAlreadyAsked,
  renderExtensionForm,
  renderExtensionNotGiven,
  renderExtensionRequested,
  renderNoDemo,
  type ExtensionChoices,
} from './extensionPage.js';

/**
 * The front door's extension route: `GET /extension` shows the form and
 * `POST /extension` records the request. The grant is not made here: the
 * front door's role may insert the request, and the lifecycle worker's pass
 * reads it and grants it, as it starts a saved sign-up. This module holds no
 * connection to the worker's role. The response is a status and a page; the
 * entry point that serves it is not in this module.
 *
 * Nothing moves without consent: a form without it is answered 422 before
 * either port is called. The wording stored is `EXTENSION_CONSENT_WORDING`,
 * the one the form showed, and never a field the browser sent.
 */
export interface ExtensionPorts {
  /**
   * The front door's recording of a request for the address's own demo. The
   * lifecycle worker grants it on a later pass; nothing is granted here.
   */
  requestExtension(verifiedAddress: string, input: DemoExtensionInput): Promise<{ demoId: string }>;
}

export interface ExtensionRequest {
  readonly method: string;
  /** The address the identity service verified; undefined when nobody is signed in. */
  readonly verifiedAddress: string | undefined;
  /** The posted form fields, for a POST. */
  readonly fields: Readonly<Record<string, string | undefined>>;
}

export interface ExtensionResponse {
  readonly status: number;
  /** Already-escaped markup. */
  readonly body: string;
  /** With a 302: where the person is sent. */
  readonly location?: string;
}

export interface ExtensionDeps {
  readonly ports: ExtensionPorts;
  readonly contact: ProspectContact;
  readonly choices: ExtensionChoices;
}

export async function handleExtension(
  request: ExtensionRequest,
  deps: ExtensionDeps
): Promise<ExtensionResponse> {
  const { contact, choices, ports } = deps;
  // Signed-out visitors on the front door go to log in (workspace#5315).
  if (request.verifiedAddress === undefined) return { status: 302, body: '', location: '/login' };
  if (request.method === 'GET') {
    return { status: 200, body: renderExtensionForm(contact, choices) };
  }
  if (request.method !== 'POST') return { status: 405, body: '' };

  const parsed = parseExtensionForm(request.fields);
  if (!parsed.ok) {
    return { status: 422, body: renderExtensionForm(contact, choices, parsed.field) };
  }
  try {
    await ports.requestExtension(request.verifiedAddress, {
      ...parsed.answers,
      consentWording: EXTENSION_CONSENT_WORDING,
    });
  } catch (error) {
    if (error instanceof InvalidDemoExtensionError) {
      const field = Object.keys(FIELDS).includes(error.field)
        ? (error.field as keyof typeof FIELDS)
        : 'stillEvaluating';
      return { status: 422, body: renderExtensionForm(contact, choices, field) };
    }
    if (error instanceof NoDemoToExtendError) return { status: 404, body: renderNoDemo(contact) };
    if (error instanceof DemoExtensionExistsError) {
      return { status: 409, body: renderExtensionAlreadyAsked(contact) };
    }
    // Not recorded: the demo is not running, so the holder is told no extension is given.
    if (error instanceof ExtensionRefusedError) {
      return { status: 200, body: renderExtensionNotGiven(contact) };
    }
    throw error;
  }
  return { status: 200, body: renderExtensionRequested(contact) };
}
