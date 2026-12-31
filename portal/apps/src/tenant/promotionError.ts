/**
 * Why a promotion step was refused or failed. The messages are fixed and never
 * carry what was posted or what the provisioning API answered, so the shell,
 * which logs only the error name, cannot leak either.
 */
export type PromotionRefusal =
  /** The signed-in tenant is not a demo: only a demo is promoted or asks about Professional. */
  | 'NOT_A_DEMO'
  | 'NO_TRIAL'
  /** The provisioning API refused the portal's own credential (401, 403) or the request itself (400). */
  | 'PROVISIONING_REFUSED'
  /** The provisioning API did not answer in time, or at all, or answered with a server error. */
  | 'PROVISIONING_UNREACHABLE'
  /** The provisioning API answered with something the contract does not allow for this call. */
  | 'UNEXPECTED_ANSWER'
  /** The tenant's own register row could not be read. */
  | 'READ_FAILED'
  /** The customer did not tick the consent box on the request form, so nothing is asked. */
  | 'CONSENT_NOT_GIVEN'
  /** The customer did not choose a period and a mail choice, or chose a value the form does not offer. */
  | 'CHOICE_NOT_GIVEN'
  /** The trial is already being ended (its term passed and the sweep has begun), so the request is not taken and nothing is asked. */
  | 'TRIAL_ENDING'
  /** During the alpha only the configured owner may upgrade a trial to Essentials; anyone else is refused before anything is read or asked. */
  | 'ALPHA_OWNER_ONLY';

const MESSAGES: Readonly<Record<PromotionRefusal, string>> = {
  NOT_A_DEMO: 'the signed-in tenant is not a demo',
  NO_TRIAL: 'the signed-in tenant came from no trial',
  PROVISIONING_REFUSED: 'the provisioning API refused the request',
  PROVISIONING_UNREACHABLE: 'the provisioning API could not be reached',
  UNEXPECTED_ANSWER: 'the provisioning API answered with something the contract does not allow',
  READ_FAILED: 'the tenant data needed for the request could not be read',
  CONSENT_NOT_GIVEN: 'the customer did not tick the consent box',
  CHOICE_NOT_GIVEN: 'the customer did not choose a period and a mail choice',
  TRIAL_ENDING: 'the trial is already being ended, so the upgrade request was not taken',
  ALPHA_OWNER_ONLY: 'during the alpha only the owner may upgrade a trial to Essentials',
};

export class PromotionError extends Error {
  readonly reason: PromotionRefusal;

  /** `cause` is kept for a caller that wants it; the shell reports the error name only. */
  constructor(reason: PromotionRefusal, options?: { readonly cause: Error }) {
    super(MESSAGES[reason], options);
    this.name = 'PromotionError';
    this.reason = reason;
  }
}
