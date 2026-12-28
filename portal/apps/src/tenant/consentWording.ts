/**
 * The words a customer reads, and agrees to, before the Essentials request is
 * sent. The request records the version of the words shown, so the exact text
 * stays findable after a later change.
 *
 * Every word is an ALL_CAPS placeholder until the owner writes it. A change of
 * words is a new version added here, and the old version stays as it was.
 */

/**
 * The version the form shows now. The browser never chooses it: the server writes it onto the request.
 * A version is `essentials-upgrade-` and the first 12 hex digits of the SHA-256 of the sentence, a newline
 * and the line (`test/consentWording.test.ts` checks this), so changed words cannot keep an old version.
 */
export const CONSENT_WORDING_VERSION = 'essentials-upgrade-bdfc4915b32d';

export interface ConsentWording {
  /** The text beside the box the customer ticks. */
  readonly sentence: string;
  /** The line under the box. */
  readonly line: string;
}

/** Every version of the words ever shown, by version. Never edited in place: a new version is added. */
export const CONSENT_WORDINGS: Readonly<Record<string, ConsentWording>> = {
  'essentials-upgrade-bdfc4915b32d': {
    sentence: 'UPGRADE_CONSENT_SENTENCE',
    line: 'UPGRADE_CONSENT_LINE',
  },
};

/** The words of the version the form shows now. */
export function currentConsentWording(): ConsentWording {
  const wording = CONSENT_WORDINGS[CONSENT_WORDING_VERSION];
  if (wording === undefined)
    throw new Error('the current consent wording is not in CONSENT_WORDINGS');
  return wording;
}
