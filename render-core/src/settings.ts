/**
 * The Ghost settings a reconciler applies, and re-applies, through the
 * Admin API. Code injection always names both keys, even empty, so drift
 * detection works; host limits render as environment instead, not here.
 * See settings.md.
 */

import type { ActivityPubSpec, CodeInjectionSpec, MailSpec } from './descriptor.js';
import { federationOn } from './environment.js';
import { renderSendingAddress } from './mail.js';
import type { ZoneConfig } from './validate.js';

export interface CodeInjectionSettings {
  readonly codeinjection_head: string;
  readonly codeinjection_foot: string;
}

/**
 * The same text for every tenant on every tier, an administrator meets
 * when they go looking for code injection and find it removed rather than
 * merely defaulted off (LLD-1 §03b: "an administrator who goes looking for
 * it meets an explainer rather than a missing menu"). The owner writes the
 * real copy; this is a placeholder.
 */
export const CODE_INJECTION_EXPLAINER = 'ALL_CAPS_PLACEHOLDER: code injection explainer copy';

/**
 * One run of the default footer credit: its words, and where they link when
 * `url` is present. A segment without a `url` is plain text. A theme prints
 * the segments in order with nothing added between them, so the spaces and
 * the full stops are part of the `text` values.
 */
export interface FooterCreditSegment {
  readonly text: string;
  readonly url?: string;
}

/**
 * The default footer credit every tenant and demo carries: the owner's wording
 * "Powered by PublicPress. Published with Ghost." with PublicPress and Ghost
 * as links (owner, 4 Dec 2026; see settings.md, "Default footer credit"). The
 * sentence pair holds Ghost's own credit, as a link to ghost.org, so a theme
 * prints it in place of Ghost's own credit rather than beside it.
 */
export const FOOTER_CREDIT_SEGMENTS: readonly FooterCreditSegment[] = [
  { text: 'Powered by ' },
  { text: 'PublicPress', url: 'https://publicpress.co.uk/' },
  { text: '. Published with ' },
  { text: 'Ghost', url: 'https://ghost.org' },
  { text: '.' },
];

export interface FooterCreditSettings {
  /** The credit, in the order it is read: text runs and linked runs. */
  readonly segments: readonly FooterCreditSegment[];
  /**
   * Always `false`: the credit above carries "Published with Ghost" as a link
   * to ghost.org, so a theme drops its own Ghost credit and the one remains.
   */
  readonly keepGhostCredit: false;
}

export interface GhostSettings extends CodeInjectionSettings {
  readonly codeInjectionExplainer: string;
  /** The same default for every kind and tier: see settings.md. */
  readonly footerCredit: FooterCreditSettings;
  readonly members_support_address: string;
  /** Always `''` (Ghost's "Theme default"): see settings.md. */
  readonly heading_font: string;
  /** Always `''` (Ghost's "Theme default"): see settings.md. */
  readonly body_font: string;
  /** True only when the descriptor says federation `on`: see `environment.ts` (federationEnvironment). */
  readonly social_web: boolean;
}

function codeInjectionSettings(codeInjection: CodeInjectionSpec): CodeInjectionSettings {
  if (codeInjection.kind === 'managed') {
    return { codeinjection_head: codeInjection.head, codeinjection_foot: codeInjection.foot };
  }
  return { codeinjection_head: '', codeinjection_foot: '' };
}

export function renderSettings(
  descriptor: {
    readonly codeInjection: CodeInjectionSpec;
    readonly mail: Pick<MailSpec, 'identity'>;
    readonly activitypub?: ActivityPubSpec;
  },
  zones: Pick<ZoneConfig, 'demoMailDomain'>
): GhostSettings {
  return {
    ...codeInjectionSettings(descriptor.codeInjection),
    codeInjectionExplainer: CODE_INJECTION_EXPLAINER,
    footerCredit: { segments: FOOTER_CREDIT_SEGMENTS, keepGhostCredit: false },
    members_support_address: renderSendingAddress(descriptor.mail.identity, zones),
    heading_font: '',
    body_font: '',
    social_web: federationOn(descriptor),
  };
}
