import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The dark theme must keep every text-on-yellow pair readable. Yellow stays yellow in
// both themes, so the text on it must be a fixed dark colour, never the light --ink.
const css = readFileSync(new URL('../static/shell.css', import.meta.url), 'utf8').replace(
  /\/\*[\s\S]*?\*\//g,
  ''
);
const YELLOW = '#ffe800';
const PAPER = '#000000';
const INK = '#ececf0';
const MIN_RATIO = 4.5;

// Selectors (as written in shell.css) whose background is yellow in the dark theme.
const YELLOW_TEXT_SELECTORS = [
  'a:hover',
  'a:focus-visible',
  'code',
  "h1 + p + p > a[href^='https://']:only-child",
  "li[data-step='ACTIVE']",
  "header > nav:not(:empty) > a:not([href='/essentials']):hover",
  "header > nav:not(:empty) > a:not([href='/essentials']):focus-visible",
  "header > nav > a[href='/essentials']",
  "header > nav > a[href='/essentials'][aria-current='page']",
];

// Hover and focus on the lone link: its background is the dark paper, so its text must be light.
const PAPER_TEXT_SELECTORS = [
  "h1 + p + p > a[href^='https://']:only-child:hover",
  "h1 + p + p > a[href^='https://']:only-child:focus-visible",
];

function luminance(hex: string): number {
  const n = parseInt(hex.replace('#', ''), 16);
  const channel = (shift: number): number => {
    const c = ((n >> shift) & 0xff) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(16) + 0.7152 * channel(8) + 0.0722 * channel(0);
}

function ratio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

// Each dark-theme rule as { selectors, body }, from the flat CSS text.
function darkRules(): Array<{ selectors: string[]; body: string }> {
  const rules: Array<{ selectors: string[]; body: string }> = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  for (const m of css.matchAll(re)) {
    const selectors = m[1]!
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.startsWith("html[data-theme='dark']"))
      .map((s) => s.replace(/^html\[data-theme='dark'\]\s*/, ''));
    if (selectors.length > 0) rules.push({ selectors, body: m[2]! });
  }
  return rules;
}

// The last dark rule that sets `color` for this selector, as a hex value.
function darkColourFor(selector: string): string | undefined {
  let colour: string | undefined;
  for (const rule of darkRules()) {
    if (!rule.selectors.includes(selector)) continue;
    const found = /(?:^|;|\{|\s)color\s*:\s*(#[0-9a-fA-F]{3,6})\s*;/.exec(rule.body + ';');
    if (found) colour = found[1];
  }
  return colour;
}

describe('dark theme contrast', () => {
  it('keeps the light text on the dark paper readable', () => {
    expect(ratio(INK, PAPER)).toBeGreaterThanOrEqual(MIN_RATIO);
  });

  for (const selector of PAPER_TEXT_SELECTORS) {
    it(`text on the dark paper is readable in the dark theme: ${selector}`, () => {
      const colour = darkColourFor(selector);
      expect(colour, `no fixed dark colour for ${selector}`).toBeDefined();
      expect(ratio(colour!, PAPER)).toBeGreaterThanOrEqual(MIN_RATIO);
    });
  }

  for (const selector of YELLOW_TEXT_SELECTORS) {
    it(`text on yellow is readable in the dark theme: ${selector}`, () => {
      const colour = darkColourFor(selector);
      expect(colour, `no fixed dark colour for ${selector}`).toBeDefined();
      expect(ratio(colour!, YELLOW)).toBeGreaterThanOrEqual(MIN_RATIO);
    });
  }
});
