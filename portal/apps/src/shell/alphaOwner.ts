/**
 * The alpha owner: the one sign-in subject that may upgrade a trial to Essentials and make a
 * sign-up with no trial, while the alpha runs. It is read from configuration
 * (`PORTAL_ALPHA_OWNER_SUBJECT`), never from a name in code. Default refusing: with no owner
 * configured, nobody may.
 */
export const ALPHA_OWNER_VARIABLE = 'PORTAL_ALPHA_OWNER_SUBJECT';

/** The alpha owner's subject, trimmed; unset or blank is absent, so nobody may. */
export function parseAlphaOwnerSubject(value: string | undefined): string | undefined {
  const subject = value?.trim() ?? '';
  return subject === '' ? undefined : subject;
}

/** Whether the signed-in subject is the configured alpha owner. */
export function mayUpgradeDuringAlpha(
  alphaOwnerSubject: string | undefined,
  subject: string
): boolean {
  return (
    alphaOwnerSubject !== undefined && alphaOwnerSubject !== '' && subject === alphaOwnerSubject
  );
}

/** What a refused person reads, word for word, from the owner. Shown in place of the refused page. */
export const ALPHA_REFUSAL_SENTENCE =
  'Paid plans are not available until private beta. Reach out for more info.';
