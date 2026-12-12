import { describe, expect, it } from 'vitest';
import { ConfigError } from '../src/shell/config.js';
import {
  indicativeQuote,
  loadPresetSheet,
  parsePresetSheet,
  PRESET_LINES,
  PRESET_SHEET_VARIABLE,
  type PresetSheet,
} from '../src/tenant/indicativeQuote.js';

/** Test values only: no price here is the owner's, and none is quoted to anyone. */
const SHEET: PresetSheet = {
  CUSTOM_THEME: [
    { band: 'small', pence: 1000 },
    { band: 'large', pence: 2500 },
  ],
  MIGRATION_SUPPORT: [{ band: 'small', pence: 300 }],
  DOMAIN_DNS_SUPPORT: [],
  CUSTOM_CODE_PORTING: [{ band: 'small', pence: 700 }],
};

const sheetFile = (overrides: Record<string, unknown> = {}): string =>
  JSON.stringify({
    CUSTOM_THEME: [{ band: 'small', pence: 1000 }],
    MIGRATION_SUPPORT: [{ band: 'small', pence: 300 }],
    DOMAIN_DNS_SUPPORT: [],
    CUSTOM_CODE_PORTING: [{ band: 'small', pence: 700 }],
    ...overrides,
  });

describe('indicativeQuote', () => {
  it('quotes nothing while no sheet is configured', () => {
    expect(indicativeQuote(undefined, [{ line: 'CUSTOM_THEME', band: 'small' }])).toEqual({
      kind: 'NO_INDICATIVE_QUOTE',
    });
  });

  it('sums the named bands into a total', () => {
    const quote = indicativeQuote(SHEET, [
      { line: 'CUSTOM_THEME', band: 'large' },
      { line: 'MIGRATION_SUPPORT', band: 'small' },
    ]);
    expect(quote).toEqual({
      kind: 'QUOTED',
      items: [
        { line: 'CUSTOM_THEME', band: 'large', pence: 2500 },
        { line: 'MIGRATION_SUPPORT', band: 'small', pence: 300 },
      ],
      totalPence: 2800,
    });
  });

  it('control case: a line with no price yields no quote, never zero', () => {
    const quote = indicativeQuote(SHEET, [
      { line: 'CUSTOM_THEME', band: 'small' },
      { line: 'DOMAIN_DNS_SUPPORT', band: 'small' },
    ]);
    expect(quote).toEqual({ kind: 'NO_INDICATIVE_QUOTE' });
  });

  it('refuses a band the sheet does not hold for that line', () => {
    expect(indicativeQuote(SHEET, [{ line: 'CUSTOM_THEME', band: 'huge' }])).toEqual({
      kind: 'NO_INDICATIVE_QUOTE',
    });
  });

  it('refuses a line that is not one of the four presets', () => {
    const selection = { line: 'HOURLY_RATE', band: 'small' } as unknown as {
      line: 'CUSTOM_THEME';
      band: string;
    };
    expect(indicativeQuote(SHEET, [selection])).toEqual({ kind: 'NO_INDICATIVE_QUOTE' });
  });

  it('quotes nothing for an empty selection', () => {
    expect(indicativeQuote(SHEET, [])).toEqual({ kind: 'NO_INDICATIVE_QUOTE' });
  });
});

describe('parsePresetSheet', () => {
  it('accepts a sheet with every line, an empty list meaning unpriced', () => {
    const sheet = parsePresetSheet(sheetFile());
    expect(PRESET_LINES.every((line) => Array.isArray(sheet[line]))).toBe(true);
    expect(sheet.DOMAIN_DNS_SUPPORT).toEqual([]);
  });

  it('refuses a sheet that leaves a line out, rather than defaulting it', () => {
    const missing = JSON.stringify({ CUSTOM_THEME: [], MIGRATION_SUPPORT: [] });
    expect(() => parsePresetSheet(missing)).toThrow(ConfigError);
  });

  it('refuses a price that is not whole pence, negative or unsafe', () => {
    for (const pence of [12.5, -1, Number.MAX_SAFE_INTEGER + 2, '1000']) {
      expect(() =>
        parsePresetSheet(sheetFile({ CUSTOM_THEME: [{ band: 'small', pence }] }))
      ).toThrow(ConfigError);
    }
  });

  it('refuses a band name that is not a slug', () => {
    expect(() =>
      parsePresetSheet(sheetFile({ CUSTOM_THEME: [{ band: 'Small Band', pence: 1 }] }))
    ).toThrow(ConfigError);
  });

  it('refuses text that is not JSON, and a list where an object belongs', () => {
    expect(() => parsePresetSheet('not json')).toThrow(ConfigError);
    expect(() => parsePresetSheet('[]')).toThrow(ConfigError);
  });
});

describe('loadPresetSheet', () => {
  const read = (path: string): string => {
    if (path === '/FAKE_PRESET_SHEET.json') return sheetFile();
    throw new Error('ENOENT');
  };

  it('gives no sheet when the variable is unset or blank', () => {
    expect(loadPresetSheet({}, read)).toBeUndefined();
    expect(loadPresetSheet({ [PRESET_SHEET_VARIABLE]: '  ' }, read)).toBeUndefined();
  });

  it('reads the named sheet file', () => {
    const sheet = loadPresetSheet({ [PRESET_SHEET_VARIABLE]: '/FAKE_PRESET_SHEET.json' }, read);
    expect(sheet?.CUSTOM_THEME).toEqual([{ band: 'small', pence: 1000 }]);
  });

  it('refuses start-up when the named file cannot be read', () => {
    expect(() => loadPresetSheet({ [PRESET_SHEET_VARIABLE]: '/missing.json' }, read)).toThrow(
      ConfigError
    );
  });
});
