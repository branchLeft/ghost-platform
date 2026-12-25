import type { JourneyStep } from '../walk.js';
import { approvalQueue, approved, consoleSignIn } from './console.js';
import {
  consoleHome,
  documentAccepted,
  documentsShown,
  homeAwaitsAcceptance,
  ownerDocumentsForm,
  ownerPublished,
  tenantSeesPublished,
} from './documents.js';
import {
  moderationForDemo,
  moderationForRealTenant,
  moderationSaved,
  realHome,
  realSignInPage,
} from './moderation.js';
import {
  demoExplainer,
  demoFaq,
  explainerPage,
  faqPage,
  visitorExplainer,
  visitorFaq,
} from './explainer.js';
import { noTrialBlocked, noTrialQueue, noTrialRefused, noTrialPage } from './noTrial.js';
import { customerHome, signInPage, tenantHome } from './signIn.js';
import { supportForm, supportSent } from './support.js';
import { askForEssentials, essentialsRequested, essentialsSite, seeMyDemo } from './tenant.js';

/**
 * The Essentials journey, in order. The six screens the waypoint names are
 * sign in, See my demo, Ask for Essentials, the owner's console sign-in, the
 * queue with its Approve button, and the Essentials site; the walk also
 * photographs the tenant's home, the request's confirmation and the queue
 * after the click, so the owner sees each hand-over. A screen added to the
 * portal is one entry here.
 */
export const JOURNEY: readonly JourneyStep[] = [
  signInPage,
  customerHome,
  seeMyDemo,
  askForEssentials,
  essentialsRequested,
  consoleSignIn,
  approvalQueue,
  approved,
  essentialsSite,
];

/**
 * A tenant with no trial to promote, here a demo slot the operator registered: its Essentials page
 * offers nothing, and a request it made earlier is refused at the owner's Approve, by name.
 */
export const NO_TRIAL_JOURNEY: readonly JourneyStep[] = [
  signInPage,
  tenantHome,
  noTrialPage,
  consoleSignIn,
  noTrialQueue,
  noTrialRefused,
  noTrialBlocked,
];

/** The journey with the owner's Approve left out: the Essentials site screen must then fail. */
export const WITHOUT_APPROVE: readonly JourneyStep[] = JOURNEY.filter(
  (step) => step.id !== approved.id
);

export { PROFESSIONAL_JOURNEY } from './professional.js';
export { FRONTDOOR_WALK } from './frontdoor.js';

/** The moderation settings page: a real tenant's, with a save, then a demo slot's. */
export const MODERATION_SETTINGS_WALK: readonly JourneyStep[] = [
  realSignInPage,
  realHome,
  moderationForRealTenant,
  moderationSaved,
  signInPage,
  tenantHome,
  moderationForDemo,
];

/** A support ticket raised from the tenant's home, to the email that carries its context. */
export const SUPPORT_TICKET_WALK: readonly JourneyStep[] = [
  signInPage,
  tenantHome,
  supportForm,
  supportSent,
];

/** The seeded document set as a tenant sees it, and the tenant's acceptance. Seed with `seedDocumentSet` first. */
export const DOCUMENT_SET_WALK: readonly JourneyStep[] = [
  signInPage,
  homeAwaitsAcceptance,
  documentsShown,
  documentAccepted,
];

/** The owner publishes a version in the console and the tenant's documents page shows it. */
export const OWNER_PUBLISHES_DOCUMENT_WALK: readonly JourneyStep[] = [
  consoleSignIn,
  consoleHome,
  ownerDocumentsForm,
  ownerPublished,
  signInPage,
  tenantHome,
  tenantSeesPublished,
];

/**
 * The explainer and the FAQ: a real tenant's two pages from its home, then the
 * demo slot's notice and the signed-out visitor's refusal, each for both pages.
 */
export const EXPLAINER_WALK: readonly JourneyStep[] = [
  realSignInPage,
  realHome,
  explainerPage,
  faqPage,
  signInPage,
  tenantHome,
  demoExplainer,
  demoFaq,
  visitorExplainer,
  visitorFaq,
];

export { ACCEPTED_JOURNEY, REFUSED_JOURNEY } from './documents.js';
export { visitorExplainer, visitorFaq } from './explainer.js';
