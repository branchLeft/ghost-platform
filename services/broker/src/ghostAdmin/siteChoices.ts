/**
 * The choices a trial visitor made on the request form that the broker writes
 * to a new site's Ghost settings on its first build. Validated here, at the
 * boundary, with the same shapes the portal stores (`COLOUR_PATTERN`,
 * `DESCRIPTION_MAX`): a value that does not fit is refused, never truncated.
 */

/** Matches portal/data/src/demoRequest.ts `COLOUR_PATTERN`. */
const COLOUR_PATTERN = /^#[0-9a-f]{6}$/;
/** Matches portal/data/src/demoRequest.ts `DESCRIPTION_MAX`. */
export const SITE_CHOICE_DESCRIPTION_MAX = 500;

export interface SiteChoices {
  readonly accentColour?: string;
  readonly description?: string;
}

/**
 * Reads the visitor's choices from an untyped record.
 *
 * @throws Error naming the field that does not fit; never echoes its value.
 */
export function parseSiteChoices(input: unknown): SiteChoices {
  if (typeof input !== 'object' || input === null) {
    throw new Error('site choices must be an object');
  }
  const record = input as Record<string, unknown>;
  const out: { accentColour?: string; description?: string } = {};
  if (record.accentColour !== undefined) {
    if (typeof record.accentColour !== 'string' || !COLOUR_PATTERN.test(record.accentColour)) {
      throw new Error('accentColour must be # followed by six lower-case hex digits');
    }
    out.accentColour = record.accentColour;
  }
  if (record.description !== undefined) {
    if (
      typeof record.description !== 'string' ||
      record.description.length < 1 ||
      record.description.length > SITE_CHOICE_DESCRIPTION_MAX
    ) {
      throw new Error(`description must be 1 to ${SITE_CHOICE_DESCRIPTION_MAX} characters`);
    }
    out.description = record.description;
  }
  return out;
}
