import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  CONSENT_WORDING_VERSION,
  CONSENT_WORDINGS,
  currentConsentWording,
  type ConsentWording,
} from '../src/tenant/consentWording.js';

/** The version a set of words must carry: the prefix and the digest of the sentence, a newline and the line. */
function versionOf(words: ConsentWording): string {
  const digest = createHash('sha256').update(`${words.sentence}\n${words.line}`).digest('hex');
  return `essentials-upgrade-${digest.slice(0, 12)}`;
}

describe('the consent words are tied to their version', () => {
  it('the version shown now is the digest of the words shown now', () => {
    expect(CONSENT_WORDING_VERSION).toBe(versionOf(currentConsentWording()));
  });

  it('every version kept names exactly the words it holds, so an old text stays findable', () => {
    for (const [version, words] of Object.entries(CONSENT_WORDINGS)) {
      expect(version).toBe(versionOf(words));
    }
  });

  it('changed words without a new version are refused', () => {
    const changed = { ...currentConsentWording(), sentence: 'CHANGED_SENTENCE' };
    expect(CONSENT_WORDING_VERSION).not.toBe(versionOf(changed));
  });
});
