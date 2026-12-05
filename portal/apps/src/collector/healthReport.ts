import { COLOUR_STATES, type ColourState } from 'ghost-platform-portal-data/owner';

/**
 * What the native program on ops1 hands the health collector, on standard
 * input, once per run: for each tenant the portal places, what each colour
 * answered, or `null` where a colour could not be read.
 *
 *   {"tenants":[{"tenant":"<slug>","scrapes":["<text>", null]}]}
 *   {"tenants":[{"tenant":"<slug>","colours":["serving","not-serving", null]}]}
 *
 * A tenant carries one or the other: the text of each colour's `/metrics` (relayed
 * by the slot's health router, and carrying the version), or what each colour's
 * health check (`/healthz` through the same router) said, which has no version in
 * it. The host program sends the texts when it read both and the states when it
 * could not. Either way `null` is a colour that could not be read.
 *
 * A sidecar's text carries no tenant name (the sidecar does not know one), so
 * the slug here is the portal's own placement record, read by the host program,
 * not something a host said about itself. Anything that is not exactly this shape refuses the whole
 * report: nothing is written from a report that cannot be trusted whole.
 */

/** The same shape the tenant name has (`TENANT_NAME_PATTERN`): a slug and nothing else. */
const SLUG = /^[a-z][a-z0-9-]{1,24}[a-z0-9]$/;

/** A tenant has two colours, a and b, and no more. */
export const MAX_COLOURS = 2;
/** A sidecar's text is a dozen short lines; more than this is not one. */
export const MAX_SCRAPE_CHARS = 16 * 1024;
export const MAX_TENANTS = 500;

export interface ScrapedTenant {
  readonly slug: string;
  /** One entry per colour the program was told to read; null where that colour was not read. */
  readonly scrapes: ReadonlyArray<string | null>;
  readonly colours?: undefined;
}

export interface CheckedTenant {
  readonly slug: string;
  readonly scrapes?: undefined;
  /** One entry per colour; null where that colour's check could not be made. */
  readonly colours: ReadonlyArray<ColourState | null>;
}

export type ReportedTenant = ScrapedTenant | CheckedTenant;

export type ReportOutcome =
  | { readonly kind: 'read'; readonly tenants: readonly ReportedTenant[] }
  | { readonly kind: 'refused' };

const REFUSED: ReportOutcome = { kind: 'refused' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnly(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => own.includes(key));
}

/** The tenants in one report, or `refused` when it is not the contract. */
export function parseHealthReport(text: string): ReportOutcome {
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    return REFUSED;
  }
  if (!isRecord(document) || !hasOnly(document, ['tenants'])) return REFUSED;
  const list = document['tenants'];
  if (!Array.isArray(list) || list.length > MAX_TENANTS) return REFUSED;

  const seen = new Set<string>();
  const tenants: ReportedTenant[] = [];
  for (const entry of list as unknown[]) {
    if (!isRecord(entry)) return REFUSED;
    const kind = hasOnly(entry, ['tenant', 'scrapes'])
      ? 'scrapes'
      : hasOnly(entry, ['tenant', 'colours'])
        ? 'colours'
        : null;
    if (kind === null) return REFUSED;
    const slug = entry['tenant'];
    const colours = entry[kind];
    if (typeof slug !== 'string' || !SLUG.test(slug) || seen.has(slug)) return REFUSED;
    if (!Array.isArray(colours) || colours.length < 1 || colours.length > MAX_COLOURS) {
      return REFUSED;
    }
    for (const colour of colours as unknown[]) {
      if (colour === null) continue;
      if (kind === 'scrapes') {
        if (typeof colour !== 'string' || colour.length > MAX_SCRAPE_CHARS) return REFUSED;
      } else if (!(COLOUR_STATES as readonly unknown[]).includes(colour)) {
        return REFUSED;
      }
    }
    seen.add(slug);
    tenants.push(
      kind === 'scrapes'
        ? { slug, scrapes: colours as Array<string | null> }
        : { slug, colours: colours as Array<ColourState | null> }
    );
  }
  return { kind: 'read', tenants };
}
