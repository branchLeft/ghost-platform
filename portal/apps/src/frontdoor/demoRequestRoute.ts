import {
  DemoRequestErasureOwedError,
  DemoRequestExistsError,
  InvalidDemoRequestError,
  type DemoRequestInput,
} from 'ghost-platform-portal-data/prospect';
import { shownSentences, type GatedSentence } from './factGates.js';
import { checkLogo, LogoRefusedError, type LogoCheckOptions } from './logoCheck.js';
import { SIGN_IN_REQUIRED } from './accountPage.js';
import {
  DEMO_CONSENT_WORDING,
  DEMO_EXPLAINER_WORDING,
  DEMO_FIELDS,
  parseDemoRequestForm,
  renderDemoRequestForm,
  stepRefusing,
  type DemoRequestChoices,
} from './demoRequestPage.js';
import { mayUpgradeDuringAlpha, type AlphaOwner } from '../shell/alphaOwner.js';

/**
 * The front door's demo request route: `GET` shows the form's first step, or sends a
 * person who already has a request or a trial to their trial page, and
 * `POST` shows the step asked for or, from the last one, records the request
 * for the signed-in address. The record is written only after the
 * logo, when one is posted, has been checked by the safety service; a refused
 * logo is answered 422 before the port is called, so it leaves no row. The
 * port is the data layer's `ProspectDb.submit`, which holds the table's rules
 * and the database's clock: this module takes no time from a caller.
 *
 * Signed out is 401 before anything is read. The session supplies the verified
 * subject and address; the form's fields never supply them. The consent wording
 * is recorded only for a ticked box; a request without it is as good as any.
 */
export interface DemoRequestPorts {
  submit(input: DemoRequestInput): Promise<{ demoId: string }>;
  /** Whether the address already holds a request, so that `submit` would refuse another. */
  hasOpenRequest(verifiedAddress: string): Promise<boolean>;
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
  /** With a 302: where the person is sent. */
  readonly location?: string;
}

export interface DemoRequestDeps {
  readonly ports: DemoRequestPorts;
  readonly choices: DemoRequestChoices;
  readonly logo: LogoCheckOptions;
  /** Who may sign up with no trial: only they are shown the link to it. */
  readonly signupOwner?: AlphaOwner;
  /** Where a person reports a problem, from `FRONTDOOR_PROBLEM_EMAIL`; undefined leaves it out. */
  readonly problemEmail?: string | undefined;
}

/**
 * The sentences after a request is sent, each held back until the fact it states
 * is true (see factGates.ts). Their words are the approved ones, unchanged.
 */
export const RECEIVED_SENTENCES: readonly GatedSentence[] = [
  {
    facts: ['waitingPlace', 'clearedPlace'],
    text: 'Your trial site will be ready within minutes, or as soon as a place is free if they are all taken.',
  },
  { facts: ['arrivalMail'], text: 'We will email you the link.' },
];

/** The page after a request is sent. Exported so the gate can count its unfilled words. */
export const REQUEST_RECEIVED =
  "<h1>Thank you. We're on it.</h1>" +
  (shownSentences(RECEIVED_SENTENCES).length === 0
    ? ''
    : `<p>${shownSentences(RECEIVED_SENTENCES).join(' ')}</p>`);
// The heading links to GET /trial, the signed-in prospect's own trial page. No new words: the link
// wraps the approved heading. /trial stays a 404 until its ALL_CAPS placeholder words are approved
// (the placeholder gate in app.ts withholds it), so this link opens once the owner's words land.
const REQUEST_EXISTS =
  '<h1><a href="/trial">You already have a trial.</a></h1><p>It is one trial at a time for each email address, and yours is running or on its way.</p>';
const ERASURE_OWED =
  '<h1>You asked us to erase your data.</h1>' +
  '<p>We have not finished yet. Until we have, you cannot start a trial with this log-in.</p>';

export async function handleDemoRequest(
  request: DemoRequestRequest,
  deps: DemoRequestDeps
): Promise<DemoRequestResponse> {
  const { verifiedSubject, verifiedAddress } = request;
  if (verifiedSubject === undefined || verifiedAddress === undefined) {
    return { status: 401, body: SIGN_IN_REQUIRED };
  }
  const offersSignup = mayUpgradeDuringAlpha(deps.signupOwner ?? {}, {
    subject: verifiedSubject,
    address: verifiedAddress,
  });
  if (request.method === 'GET') {
    // The form would only be refused at its last step, so it is not shown.
    if (await deps.ports.hasOpenRequest(verifiedAddress)) {
      return { status: 302, body: '', location: '/trial' };
    }
    return {
      status: 200,
      body: renderDemoRequestForm(deps.choices, undefined, offersSignup, deps.problemEmail),
    };
  }
  if (request.method !== 'POST') return { status: 405, body: '' };

  const parsed = parseDemoRequestForm(request.fields, deps.choices);
  if (!parsed.send) {
    const status = parsed.refused.length === 0 ? 200 : 422;
    return {
      status,
      body: renderDemoRequestForm(deps.choices, parsed, offersSignup, deps.problemEmail),
    };
  }
  const { answers, text } = parsed;
  // The logo is refused before any row is written: a refusal here never reaches the port.
  let logoHash: string | undefined;
  if (answers.logo !== undefined) {
    try {
      logoHash = await checkLogo(answers.logo, deps.logo);
    } catch (error) {
      if (error instanceof LogoRefusedError) {
        // A refused logo is not carried on: the page that comes back does not hold it.
        const page = stepRefusing(DEMO_FIELDS.logo, { ...text, logo: '' });
        return {
          status: 422,
          body: renderDemoRequestForm(deps.choices, page, offersSignup, deps.problemEmail),
        };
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
      outletTypeOther: answers.outletTypeOther,
      ...(logoHash === undefined ? {} : { logoHash }),
      ...(answers.consent ? { consentWording: DEMO_CONSENT_WORDING } : {}),
      explainerWording: DEMO_EXPLAINER_WORDING,
    });
  } catch (error) {
    if (error instanceof InvalidDemoRequestError) {
      const page = stepRefusing(error.field, text);
      return {
        status: 422,
        body: renderDemoRequestForm(deps.choices, page, offersSignup, deps.problemEmail),
      };
    }
    if (error instanceof DemoRequestExistsError) return { status: 409, body: REQUEST_EXISTS };
    // They asked for their records to be erased and that is not finished: no new trial until then.
    if (error instanceof DemoRequestErasureOwedError) return { status: 409, body: ERASURE_OWED };
    throw error;
  }
  // A new request is never waiting yet: the provisioner admits it later. Its place in line is shown
  // on the trial page (GET /trial), which a waiting visitor reaches from here or from REQUEST_EXISTS.
  return { status: 200, body: REQUEST_RECEIVED };
}
