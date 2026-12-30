/**
 * The customer portal's feature switches: one plain list saying which new visible
 * features are off, and for whom. A feature is off for everyone except the people on
 * the owner's early list, and those people also see an "early" mark on the page.
 *
 * When a feature goes on for everyone, delete its entry here and its tests of the off
 * state. Switches are only for changes people can see, never a security fix or a
 * change to stored data.
 */

/** A switch's name: each feature in `FEATURE_SWITCHES` has one. */
export type FeatureId = (typeof FEATURE_SWITCHES)[number]['id'];

/**
 * The switches. Empty until a new visible feature exists to hold back: a feature not
 * listed here is on for everyone.
 */
export const FEATURE_SWITCHES = [] as const satisfies readonly {
  readonly id: string;
  /** Who sees the feature: the early list only, until it goes on for everyone. */
  readonly audience: 'early';
  /** What the feature is, in a few words, so an agent can find it from this list. */
  readonly what: string;
}[];

/** The one word the early list's pages carry beside an early feature. */
export const EARLY_MARK = 'early';

/**
 * Reads the early list: one account subject on each line, blank lines and lines
 * starting `#` ignored. The list is kept in a file because it names people.
 */
export function parseEarlyList(text: string): ReadonlySet<string> {
  const subjects = new Set<string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    subjects.add(line);
  }
  return subjects;
}

/**
 * Whether a feature is on for this person. Unknown features are refused, so a typo
 * fails loudly rather than showing or hiding a page by accident.
 *
 * @throws {Error} UNKNOWN_FEATURE when the id is not in `FEATURE_SWITCHES`.
 */
export function isFeatureOn(
  id: string,
  person: { readonly subject: string },
  earlyList: ReadonlySet<string>,
  switches: readonly { readonly id: string }[] = FEATURE_SWITCHES
): boolean {
  const found = switches.find((s) => s.id === id);
  if (found === undefined) {
    throw new Error(`UNKNOWN_FEATURE: ${id}`);
  }
  return earlyList.has(person.subject);
}
