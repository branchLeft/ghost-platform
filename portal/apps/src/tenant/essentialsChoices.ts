import { PromotionError } from './promotionError.js';

/** How often the customer pays for Essentials: £15 a month, or £150 a year. */
export const PERIODS = ['monthly', 'yearly'] as const;
export type Period = (typeof PERIODS)[number];

/** Where the customer's email is sent from: our mail server, Sweego, or their own Mailgun. */
export const MAIL_CHOICES = ['ours', 'sweego', 'mailgun'] as const;
export type MailChoice = (typeof MAIL_CHOICES)[number];

export interface EssentialsChoices {
  readonly period: Period;
  readonly mail: MailChoice;
}

/**
 * Reads the two choices the form posted. Neither is defaulted: a missing or
 * unknown value is refused before the provisioning API is asked.
 *
 * @throws {PromotionError} CHOICE_NOT_GIVEN
 */
export function readEssentialsChoices(form: URLSearchParams): EssentialsChoices {
  const period = form.get('period');
  const mail = form.get('mail');
  if (!isOneOf(PERIODS, period) || !isOneOf(MAIL_CHOICES, mail)) {
    throw new PromotionError('CHOICE_NOT_GIVEN');
  }
  return { period, mail };
}

function isOneOf<T extends string>(allowed: readonly T[], value: string | null): value is T {
  return value !== null && (allowed as readonly string[]).includes(value);
}
