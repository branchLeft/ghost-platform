/**
 * The curated lists the front door offers: a theme from the curated set, a
 * font from the subset, an outlet type, the platform somebody is moving from.
 * A choice is held as its slug. The table fixes only the slug's shape, so
 * membership is enforced by parseDemoRequest in demoRequest.ts.
 *
 * The themes, the fonts and the outlet types are the owner's, names and order. A
 * label the owner has not written yet is an ALL_CAPS placeholder, and so is the
 * landing text.
 */

export interface CuratedChoice {
  /** The slug the record holds; it matches the table's slug shape. */
  readonly slug: string;
  /** The owner's words, or an ALL_CAPS placeholder until they are written. */
  readonly label: string;
}

/** The choice, last on its list, that asks for the visitor's own words. */
export const OTHER = 'other';

export const CURATED_THEMES: readonly CuratedChoice[] = [
  { slug: 'casper', label: 'Casper' },
  { slug: 'source', label: 'Source' },
  { slug: 'london', label: 'London' },
  { slug: 'ruby', label: 'Ruby' },
  { slug: 'edition', label: 'Edition' },
  { slug: 'digest', label: 'Digest' },
  { slug: 'bulletin', label: 'Bulletin' },
  { slug: 'journal', label: 'Journal' },
  { slug: 'headline', label: 'Headline' },
  { slug: 'solo', label: 'Solo' },
  { slug: 'episode', label: 'Episode' },
  { slug: 'starter', label: 'Starter' },
];

export const CURATED_FONTS: readonly CuratedChoice[] = [
  { slug: 'inter', label: 'Inter' },
  { slug: 'lora', label: 'Lora' },
  { slug: 'eb-garamond', label: 'EB Garamond' },
  { slug: 'mulish', label: 'Mulish' },
  { slug: 'jetbrains-mono', label: 'JetBrains Mono' },
  { slug: 'source-serif-4', label: 'Source Serif 4' },
  { slug: 'ibm-plex-sans', label: 'IBM Plex Sans' },
  { slug: 'ibm-plex-serif', label: 'IBM Plex Serif' },
  { slug: 'ibm-plex-mono', label: 'IBM Plex Mono' },
  { slug: 'space-grotesk', label: 'Space Grotesk' },
];

export const CURATED_OUTLET_TYPES: readonly CuratedChoice[] = [
  { slug: 'local-news', label: 'Local news' },
  { slug: OTHER, label: 'Another kind of publication' },
];

/** The software somebody may be moving from. */
export const CURATED_PLATFORMS: readonly CuratedChoice[] = [
  { slug: 'wordpress', label: 'PLATFORM_WORDPRESS' },
  { slug: 'substack', label: 'PLATFORM_SUBSTACK' },
  { slug: 'squarespace', label: 'PLATFORM_SQUARESPACE' },
  { slug: 'wix', label: 'PLATFORM_WIX' },
  { slug: 'medium', label: 'PLATFORM_MEDIUM' },
  { slug: 'mailchimp', label: 'PLATFORM_MAILCHIMP' },
  { slug: 'beehiiv', label: 'PLATFORM_BEEHIIV' },
  { slug: 'blogger', label: 'PLATFORM_BLOGGER' },
  { slug: 'drupal', label: 'PLATFORM_DRUPAL' },
  { slug: OTHER, label: 'PLATFORM_OTHER' },
];

/** How large the prospect's audience is: a band, held as its slug. PLACEHOLDERS until the owner rules on the bands. */
export const CURATED_AUDIENCE_SIZES: readonly CuratedChoice[] = [
  { slug: 'audience-small', label: 'AUDIENCE_SMALL_LABEL' },
  { slug: 'audience-medium', label: 'AUDIENCE_MEDIUM_LABEL' },
  { slug: 'audience-large', label: 'AUDIENCE_LARGE_LABEL' },
];

/** When the prospect would move: a horizon, held as its slug. PLACEHOLDERS until the owner rules on the horizons. */
export const CURATED_MOVE_WHEN: readonly CuratedChoice[] = [
  { slug: 'move-soon', label: 'MOVE_SOON_LABEL' },
  { slug: 'move-later', label: 'MOVE_LATER_LABEL' },
  { slug: 'move-unsure', label: 'MOVE_UNSURE_LABEL' },
];

/** The landing shown after a verified request: placeholder text until the owner authorises the wording. */
export const LANDING_PLACEHOLDER = {
  heading: 'REQUEST_RECEIVED_HEADING',
  body: 'REQUEST_RECEIVED_BODY',
} as const;

/** True only when the slug is one of the list's members. */
export function isListed(list: readonly CuratedChoice[], slug: string): boolean {
  return list.some((choice) => choice.slug === slug);
}
