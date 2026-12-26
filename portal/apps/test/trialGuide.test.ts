import { describe, expect, it } from 'vitest';
import { InvalidTenantKindError } from 'ghost-platform-portal-data/tenant';
import { guideBody, renderExplainerPage } from '../src/tenant/explainerPages.js';
import { renderTrialGuide, TRIAL_GUIDE_SECTIONS } from '../src/tenant/trialGuide.js';

/** The text a reader sees: every tag removed, then split into words. */
const wordsOf = (html: string): string[] =>
  html
    .replace(/<[^>]*>/g, ' ')
    .split(/\s+/)
    .filter((word) => word.length > 0);

const ALL_CAPS = /^[A-Z0-9_]+$/;

describe('the trial guide', () => {
  it('has a placeholder for every heading and every sentence', () => {
    expect(TRIAL_GUIDE_SECTIONS.length).toBeGreaterThanOrEqual(5);
    for (const section of TRIAL_GUIDE_SECTIONS) {
      expect(section.heading).toMatch(ALL_CAPS);
      expect(section.sentences.length).toBeGreaterThan(0);
      for (const sentence of section.sentences) expect(sentence).toMatch(ALL_CAPS);
    }
  });

  it('shows only placeholders to the reader', () => {
    for (const word of wordsOf(renderTrialGuide())) expect(word).toMatch(ALL_CAPS);
  });

  it('names what a trial does differently, one sentence each', () => {
    const different = TRIAL_GUIDE_SECTIONS.find((s) => s.heading.includes('DIFFERENT'));
    expect(different?.sentences).toEqual([
      'TRIAL_GUIDE_DIFFERENT_READERS_CANNOT_LOG_IN',
      'TRIAL_GUIDE_DIFFERENT_STRIPE_CANNOT_BE_CONNECTED',
      'TRIAL_GUIDE_DIFFERENT_SEARCH_ENGINES_CANNOT_SEE_THE_SITE',
      'TRIAL_GUIDE_DIFFERENT_SOCIAL_WEB_IS_OFF',
      'TRIAL_GUIDE_DIFFERENT_COMMENT_CHECKS_AND_HELD_COMMENTS_ARE_OFF',
    ]);
  });

  it('gives a DEMO slot the trial guide and a REAL tenant the explainer', async () => {
    const demo = await guideBody('scope', async () => 'DEMO');
    expect(demo).toBe(renderTrialGuide());
    const real = await guideBody('scope', async () => 'REAL');
    expect(real).toBe(renderExplainerPage());
  });

  it('refuses a kind it does not recognise', async () => {
    await expect(guideBody('scope', async () => 'TRIAL')).rejects.toBeInstanceOf(
      InvalidTenantKindError
    );
  });
});
