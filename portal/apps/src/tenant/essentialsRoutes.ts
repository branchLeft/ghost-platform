import type { TenantKind, TenantScope } from 'ghost-platform-portal-data/tenant';
import type { NavItem } from '../shell/html.js';
import { randomUUID } from 'node:crypto';
import { currentConsentWording, CONSENT_WORDING_VERSION } from './consentWording.js';
import { readEssentialsChoices } from './essentialsChoices.js';
import { PromotionError } from './promotionError.js';
import { ALPHA_REFUSAL_SENTENCE, mayUpgradeDuringAlpha } from '../shell/alphaOwner.js';
import { UpgradeHoldRefusedError } from 'ghost-platform-portal-data/tenant';
import {
  ESSENTIALS_OPEN_PATH,
  ESSENTIALS_PATH,
  ESSENTIALS_SENT_PATH,
  ESSENTIALS_SEND_PATH,
  ESSENTIALS_UNAVAILABLE_PATH,
  renderEssentialsForm,
  renderEssentialsOnPlan,
  renderEssentialsOtherRequestOpen,
  renderEssentialsSent,
  renderEssentialsUnavailable,
  renderNotForThisTenant,
} from './promotionPages.js';
import { readOwnDemo } from './demoScreen.js';
import { requestPromotion, type PromotionOutcome } from './promotionRequest.js';
import type { ProvisioningSettings } from './provisioningSettings.js';
import type { ThirdPartyOff } from './thirdPartyOff.js';

/** The one read the promotion screens need of the tenant data layer. `TenantDb` satisfies it. */
export interface KindReader {
  ownKind(scope: TenantScope): Promise<TenantKind>;
}

/** The trial the bound tenant came from, null when there is none. `TenantDb` satisfies it. */
export interface TrialReader {
  ownTrial(scope: TenantScope): Promise<string | null>;
}

/**
 * The hold on the bound tenant's trial while its upgrade request is open. `TenantDb` satisfies it.
 * `hold` returns the open hold and whether this call opened it; `release` ends a hold this call
 * opened, with a named reason.
 */
export interface UpgradeHolds {
  holdForUpgrade(scope: TenantScope): Promise<{ holdId: string; created: boolean }>;
  releaseHold(scope: TenantScope, holdId: string, reason: 'controller-not-recorded'): Promise<void>;
}

export type PromotionPage = (
  scope: TenantScope,
  identity: { readonly subject: string }
) => Promise<string>;
export type PromotionAction = (
  scope: TenantScope,
  identity: { readonly subject: string },
  form: URLSearchParams
) => Promise<string>;

/** What a group of screens adds to the tenant portal; empty, it adds nothing. */
export interface RouteSet {
  readonly nav: readonly NavItem[];
  readonly pages: Readonly<Record<string, PromotionPage>>;
  readonly actions: Readonly<Record<string, PromotionAction>>;
}

export const NO_ROUTES: RouteSet = { nav: [], pages: {}, actions: {} };

/** Where each answer of the contract lands. A closed table: nothing from the request picks it. */
const LANDING: Readonly<Record<PromotionOutcome, string>> = {
  REQUESTED: ESSENTIALS_SENT_PATH,
  OTHER_REQUEST_OPEN: ESSENTIALS_OPEN_PATH,
  NOT_PROMOTABLE: ESSENTIALS_UNAVAILABLE_PATH,
};

/**
 * Opens (or finds) the upgrade hold for the bound trial. A demo that is ending or gone refuses in
 * words: nothing is asked of the API.
 */
async function openHold(
  holds: UpgradeHolds,
  scope: TenantScope
): Promise<{ holdId: string; created: boolean }> {
  try {
    return await holds.holdForUpgrade(scope);
  } catch (error) {
    if (error instanceof UpgradeHoldRefusedError) {
      throw new PromotionError(error.refusal === 'not-a-trial' ? 'NO_TRIAL' : 'TRIAL_ENDING');
    }
    throw new PromotionError('READ_FAILED', error instanceof Error ? { cause: error } : undefined);
  }
}

/**
 * Ends a hold this call opened, because the API definitely did not record the request. A failed
 * release keeps the hold: that is the safe side, and the customer's answer is not changed.
 */
async function releaseOrKeep(
  holds: UpgradeHolds,
  scope: TenantScope,
  holdId: string
): Promise<void> {
  try {
    await holds.releaseHold(scope, holdId, 'controller-not-recorded');
  } catch {
    // Kept on purpose: the trial stays until the release can be written.
  }
}

/** The kind of the bound tenant, read fresh; a failed read is a refusal, so the shell logs a name and not a driver's. */
export async function readKind(reader: KindReader, scope: TenantScope): Promise<TenantKind> {
  try {
    return await reader.ownKind(scope);
  } catch (error) {
    throw new PromotionError('READ_FAILED', error instanceof Error ? { cause: error } : undefined);
  }
}

/** Whether the bound tenant came from a trial, read fresh; a failed read is a refusal, as for the kind. */
async function hasTrial(reader: TrialReader, scope: TenantScope): Promise<boolean> {
  try {
    return (await reader.ownTrial(scope)) !== null;
  } catch (error) {
    throw new PromotionError('READ_FAILED', error instanceof Error ? { cause: error } : undefined);
  }
}

/**
 * Whether the bound tenant's demo is PROMOTED, read from the provisioning API the same way the
 * demo screen reads it. A failed read answers false: the form is offered as it was before this
 * check, and the request itself is still refused by the API if the trial is no longer open.
 */
async function isPromoted(settings: ProvisioningSettings, scope: TenantScope): Promise<boolean> {
  try {
    return (await readOwnDemo(settings, scope))?.state === 'PROMOTED';
  } catch {
    return false;
  }
}

/**
 * The Essentials request. The page is a form with no field; the action asks
 * the provisioning API, through the generated client, to record one request
 * for the tenant bound at sign-in. The tenant is read from the scope and from
 * nothing the request carries. The one who may ask is the customer who came
 * from a trial: signing up makes them a `REAL` tenant with that trial on their
 * register row. A tenant with no trial, a demo slot included, is refused before
 * the API is asked: a demo slot can never be approved, and a sign-up with no
 * trial has asked already by signing up. With no settings the screens do not
 * exist.
 */
export function createEssentialsRoutes(
  settings: ProvisioningSettings | undefined,
  reader: TrialReader & UpgradeHolds,
  thirdPartyOff?: ThirdPartyOff,
  alphaOwnerSubject?: string
): RouteSet {
  if (settings === undefined) return NO_ROUTES;
  const pages: Record<string, PromotionPage> = {
    // A non-owner is shown the refusal in place of the form, before the trial is read.
    [ESSENTIALS_PATH]: async (scope, identity) => {
      if (!mayUpgradeDuringAlpha(alphaOwnerSubject, identity.subject))
        return `<p>${ALPHA_REFUSAL_SENTENCE}</p>`;
      if (!(await hasTrial(reader, scope))) return renderNotForThisTenant();
      // A trial already promoted is on the plan: no second request is offered.
      if (await isPromoted(settings, scope)) return renderEssentialsOnPlan();
      return renderEssentialsForm(currentConsentWording(), thirdPartyOff?.onboardingLine());
    },
    [ESSENTIALS_SENT_PATH]: async () => renderEssentialsSent(),
    [ESSENTIALS_OPEN_PATH]: async () => renderEssentialsOtherRequestOpen(),
    [ESSENTIALS_UNAVAILABLE_PATH]: async () => renderEssentialsUnavailable(),
  };
  const actions: Record<string, PromotionAction> = {
    [ESSENTIALS_SEND_PATH]: async (scope, identity, form) => {
      // Server-side and first: a non-owner is refused before the form, the trial, or the API is read.
      if (!mayUpgradeDuringAlpha(alphaOwnerSubject, identity.subject)) {
        throw new PromotionError('ALPHA_OWNER_ONLY');
      }
      const tenant = scope.tenantId;
      // Only the box is read. The consent's id and time are made here, never taken from the browser.
      if (form.get('consent') !== 'yes') throw new PromotionError('CONSENT_NOT_GIVEN');
      const choices = readEssentialsChoices(form);
      if (!(await hasTrial(reader, scope))) throw new PromotionError('NO_TRIAL');
      // The hold is written before the API is asked, so no sweep can pass the request. A demo that
      // is already ending refuses the request here, and the API is never asked.
      const held = await openHold(reader, scope);
      const consent = {
        id: randomUUID(),
        recorded_at: new Date().toISOString(),
        wording_version: CONSENT_WORDING_VERSION,
      };
      let outcome: PromotionOutcome;
      try {
        outcome = await requestPromotion(settings, tenant, 'essentials', consent, choices);
      } catch (error) {
        // Only a definite refusal of the API ends the hold. A timeout, a server error or an answer
        // the contract does not allow leaves it open: the request may have been recorded.
        if (
          held.created &&
          error instanceof PromotionError &&
          error.reason === 'PROVISIONING_REFUSED'
        ) {
          await releaseOrKeep(reader, scope, held.holdId);
        }
        throw error;
      }
      // Recorded: the hold stays until the promotion takes over. Refused by the API as not
      // promotable: the hold this call opened ends. Another request open (OTHER_REQUEST_OPEN)
      // keeps it, since the customer's request is not known to be unrecorded.
      if (outcome === 'NOT_PROMOTABLE' && held.created) {
        await releaseOrKeep(reader, scope, held.holdId);
      }
      return LANDING[outcome];
    },
  };
  return { nav: [{ label: 'Essentials', href: ESSENTIALS_PATH }], pages, actions };
}
