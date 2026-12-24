/**
 * The guide a trial (a DEMO slot) reads in the tenant portal. Structure and
 * routing only: every sentence a reader sees is an ALL_CAPS placeholder naming
 * what the owner's copy must cover. The owner approves the words; until then
 * the placeholders stand in the code.
 *
 * Each sentence below states something that must be true of a trial, and the
 * check or setting behind it is named in the pull request that introduced it:
 * - readers cannot log in: emails reach only the visitor's own address;
 * - Stripe cannot be connected for a trial;
 * - search engines cannot see a trial's site;
 * - the social web is off for a trial (the federation page answers with one line);
 * - comment checks and held comments are off (the moderation page answers with one line).
 */

export interface TrialGuideSection {
  readonly heading: string;
  readonly sentences: readonly string[];
}

export const TRIAL_GUIDE_SECTIONS: readonly TrialGuideSection[] = [
  {
    heading: 'TRIAL_GUIDE_START_HEADING',
    sentences: ['TRIAL_GUIDE_START_WHERE_TO_WRITE', 'TRIAL_GUIDE_START_HOW_TO_OPEN_YOUR_SITE'],
  },
  {
    heading: 'TRIAL_GUIDE_PUBLISH_HEADING',
    sentences: ['TRIAL_GUIDE_PUBLISH_HOW_TO_PUBLISH'],
  },
  {
    heading: 'TRIAL_GUIDE_LOOK_HEADING',
    sentences: ['TRIAL_GUIDE_LOOK_HOW_TO_CHANGE_THE_LOOK'],
  },
  {
    heading: 'TRIAL_GUIDE_SHOW_HEADING',
    sentences: ['TRIAL_GUIDE_SHOW_HOW_TO_SHOW_PEOPLE'],
  },
  {
    heading: 'TRIAL_GUIDE_DIFFERENT_HEADING',
    sentences: [
      'TRIAL_GUIDE_DIFFERENT_READERS_CANNOT_LOG_IN',
      'TRIAL_GUIDE_DIFFERENT_STRIPE_CANNOT_BE_CONNECTED',
      'TRIAL_GUIDE_DIFFERENT_SEARCH_ENGINES_CANNOT_SEE_THE_SITE',
      'TRIAL_GUIDE_DIFFERENT_SOCIAL_WEB_IS_OFF',
      'TRIAL_GUIDE_DIFFERENT_COMMENT_CHECKS_AND_HELD_COMMENTS_ARE_OFF',
    ],
  },
  {
    heading: 'TRIAL_GUIDE_END_HEADING',
    sentences: [
      'TRIAL_GUIDE_END_WHAT_HAPPENS_WHEN_THE_SEVEN_DAYS_ARE_UP',
      'TRIAL_GUIDE_END_ONE_EXTENSION_OF_SEVEN_DAYS',
    ],
  },
];

/** The trial's guide page: a title, then each section's heading and sentences. */
export function renderTrialGuide(): string {
  const sections = TRIAL_GUIDE_SECTIONS.map(
    (section) =>
      `<section><h2>${section.heading}</h2>` +
      section.sentences.map((sentence) => `<p>${sentence}</p>`).join('') +
      '</section>'
  ).join('');
  return `<h1>TRIAL_GUIDE_TITLE</h1>${sections}`;
}
