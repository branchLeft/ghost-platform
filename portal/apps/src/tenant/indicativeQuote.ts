import { ConfigError, type FileReader } from '../shell/config.js';

/**
 * The indicative quote: a price for the presets a request names, computed from
 * the preset sheet. The sheet is the owner's. The platform holds no price of
 * its own: the structure (four lines, each banded) is fixed here, and every
 * figure comes from the sheet file the owner writes. Where a figure is missing
 * the answer is NO_INDICATIVE_QUOTE, never a total with a zero in it.
 */

/** The four preset lines the owner confirmed on 3 Oct 2026. */
export const PRESET_LINES = [
  'CUSTOM_THEME',
  'MIGRATION_SUPPORT',
  'DOMAIN_DNS_SUPPORT',
  'CUSTOM_CODE_PORTING',
] as const;
export type PresetLine = (typeof PRESET_LINES)[number];

/** A band's name: the owner's, held as a slug. */
export const BAND_PATTERN = /^[a-z0-9-]{1,40}$/;

/** One band of one line and its price in pence. Whole pence only, never negative. */
export interface PresetBand {
  readonly band: string;
  readonly pence: number;
}

/** Every line with its bands. An empty list means the line has no price yet, and a quote naming it is refused. */
export type PresetSheet = Readonly<Record<PresetLine, readonly PresetBand[]>>;

/** One selection a request makes: a line and the band the request falls in. */
export interface PresetSelection {
  readonly line: PresetLine;
  readonly band: string;
}

export interface QuoteItem {
  readonly line: PresetLine;
  readonly band: string;
  readonly pence: number;
}

export type IndicativeQuote =
  | { readonly kind: 'QUOTED'; readonly items: readonly QuoteItem[]; readonly totalPence: number }
  | { readonly kind: 'NO_INDICATIVE_QUOTE' };

export const PRESET_SHEET_VARIABLE = 'PORTAL_PRESET_SHEET_FILE';

const NO_QUOTE: IndicativeQuote = { kind: 'NO_INDICATIVE_QUOTE' };

/**
 * The quote for a set of selections. Any selection that names an unknown line,
 * a band the sheet does not hold for that line, or a line with no price, makes
 * the whole quote NO_INDICATIVE_QUOTE. An empty selection is not quoted either.
 */
export function indicativeQuote(
  sheet: PresetSheet | undefined,
  selections: readonly PresetSelection[]
): IndicativeQuote {
  if (sheet === undefined || selections.length === 0) return NO_QUOTE;
  const items: QuoteItem[] = [];
  for (const selection of selections) {
    const bands = (PRESET_LINES as readonly string[]).includes(selection.line)
      ? sheet[selection.line]
      : undefined;
    const found = bands?.find((candidate) => candidate.band === selection.band);
    if (found === undefined) return NO_QUOTE;
    items.push({ line: selection.line, band: found.band, pence: found.pence });
  }
  const totalPence = items.reduce((sum, item) => sum + item.pence, 0);
  if (!Number.isSafeInteger(totalPence)) return NO_QUOTE;
  return { kind: 'QUOTED', items, totalPence };
}

function refuse(message: string): ConfigError {
  return new ConfigError(`${PRESET_SHEET_VARIABLE}: ${message}`);
}

/** Parses the sheet file's content. A missing line, a bad band or a bad price is refused; nothing is defaulted. */
export function parsePresetSheet(raw: string): PresetSheet {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw refuse('the sheet is not JSON');
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw refuse('the sheet is not an object');
  }
  const sheet = {} as Record<PresetLine, PresetBand[]>;
  for (const line of PRESET_LINES) {
    const bands: unknown = (data as Record<string, unknown>)[line];
    if (!Array.isArray(bands)) throw refuse(`line ${line} is missing`);
    sheet[line] = bands.map((entry: unknown): PresetBand => {
      if (typeof entry !== 'object' || entry === null) throw refuse(`line ${line} has a bad band`);
      const { band, pence } = entry as Record<string, unknown>;
      if (typeof band !== 'string' || !BAND_PATTERN.test(band)) {
        throw refuse(`line ${line} has a band name that is not a slug`);
      }
      if (typeof pence !== 'number' || !Number.isSafeInteger(pence) || pence < 0) {
        throw refuse(`line ${line} band ${band} has a price that is not whole pence`);
      }
      return { band, pence };
    });
  }
  return sheet;
}

/**
 * The sheet, or undefined when the variable is unset or blank (no quote is
 * given, and the page says so). A variable that is set must name a readable,
 * well-formed sheet; otherwise start-up is refused rather than quoting from a
 * partial sheet.
 */
export function loadPresetSheet(
  env: Readonly<Record<string, string | undefined>>,
  read: FileReader
): PresetSheet | undefined {
  const file = env[PRESET_SHEET_VARIABLE];
  if (file === undefined || file.trim() === '') return undefined;
  let raw: string;
  try {
    raw = read(file.trim());
  } catch {
    throw refuse('the sheet file cannot be read');
  }
  return parsePresetSheet(raw);
}
