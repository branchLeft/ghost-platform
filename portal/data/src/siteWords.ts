/**
 * The words a customer gives for their site at sign-up: the publication's name, which
 * becomes the site's title, and an optional tagline. Both are the customer's own data,
 * kept as typed. The rules are held once here, for the table's checks and the code's
 * parsing. The pattern is a PostgreSQL regular expression and a JavaScript one at the
 * same time, so it uses only syntax both read the same way.
 *
 * The app host holds the same limits when it makes the site's owner: a value accepted
 * here must be accepted there, or a site stops half made after its approval.
 */
export const PUBLICATION_NAME_MAX = 100;
export const TAGLINE_MAX = 200;

/**
 * One line, in any script: no control character, no line or paragraph separator, no
 * character that changes the direction of the text around it, and no space or hyphen
 * first (the host hands the value to a program, where a first hyphen reads as an option).
 */
export const SITE_WORDS_PATTERN =
  '^(?![-\\s])[^\\u0001-\\u001f\\u007f-\\u009f\\u2028\\u2029\\u202a-\\u202e\\u2066-\\u2069]+$';
const SITE_WORDS = new RegExp(SITE_WORDS_PATTERN, 'u');
/** What PostgreSQL's text type cannot hold: a zero character, or half of a surrogate pair. */
const UNSTORABLE = /[\0\p{Cs}]/u;

export interface SiteWordsInput {
  readonly publicationName: string;
  readonly tagline?: string | undefined;
}

export interface SiteWords {
  readonly publicationName: string;
  /** Null when the customer gave none: the site opens with an empty tagline. */
  readonly tagline: string | null;
}

/** A name or tagline the table would refuse. Names the field and never the value. */
export class InvalidSiteWordsError extends Error {
  constructor(readonly field: 'publicationName' | 'tagline') {
    super(`sign-up: ${field} is missing or malformed`);
    this.name = 'InvalidSiteWordsError';
  }
}

function usable(value: string, max: number): boolean {
  return [...value].length <= max && SITE_WORDS.test(value) && !UNSTORABLE.test(value);
}

/** The words as the register holds them: outer space removed, nothing else changed. */
export function parseSiteWords(input: SiteWordsInput): SiteWords {
  const { publicationName, tagline = '' } = input;
  if (typeof publicationName !== 'string') throw new InvalidSiteWordsError('publicationName');
  if (typeof tagline !== 'string') throw new InvalidSiteWordsError('tagline');
  const name = publicationName.trim();
  const line = tagline.trim();
  if (!usable(name, PUBLICATION_NAME_MAX)) throw new InvalidSiteWordsError('publicationName');
  if (line !== '' && !usable(line, TAGLINE_MAX)) throw new InvalidSiteWordsError('tagline');
  return { publicationName: name, tagline: line === '' ? null : line };
}
