import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PAGE_HEADERS } from '../../src/app.js';
import { arrivalNoticePage, passphrasePage } from '../../src/page.js';
import { FONT_PATH, GATE_STYLESHEET } from '../../src/style.js';

const FONT_FILE = new URL('../../assets/jost.woff2', import.meta.url);

/** The text between the page's one style element's tags, exactly as the browser reads it. */
function styleText(page: string): string {
  const match = /<style>([\s\S]*?)<\/style>/.exec(page);
  if (match === null) throw new Error('the page has no style element');
  return match[1] ?? '';
}

function sha256Source(text: string): string {
  return `'sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}'`;
}

const PAGES: Readonly<Record<string, string>> = {
  'the passphrase page': passphrasePage('/', null),
  'an arrival notice page': arrivalNoticePage('DEMO_ARRIVAL_LINK_USED'),
};

describe('the policy names the page’s own style', () => {
  it.each(Object.entries(PAGES))('hashes the style text of %s', (_name, page) => {
    const csp = PAGE_HEADERS['Content-Security-Policy'] ?? '';
    expect(csp).toContain(`style-src ${sha256Source(styleText(page))};`);
  });

  it('keeps the other directives of the page policy', () => {
    const csp = PAGE_HEADERS['Content-Security-Policy'] ?? '';
    expect(csp).toContain("default-src 'none';");
    expect(csp).toContain("font-src 'self';");
    expect(csp).toContain("form-action 'self';");
    expect(csp).toContain("frame-ancestors 'none';");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).not.toContain("style-src 'self'");
  });
});

describe('the page loads nothing but the one font address', () => {
  it.each(Object.entries(PAGES))('loads only the font from %s', (_name, page) => {
    expect(page).not.toMatch(/<link/i);
    expect(page).not.toMatch(/<script/i);
    expect(page).not.toMatch(/https?:/i);
    expect(page).not.toMatch(/@import/i);
    expect(page).not.toMatch(/\s(src|href)=/i);
    expect(page.match(/<style/gi)).toHaveLength(1);
    const urls = [...styleText(page).matchAll(/url\(([^)]*)\)/gi)].map((m) => m[1]);
    expect(urls).toEqual([`'${FONT_PATH}'`]);
  });

  it('declares the Jost face from that address, with the approved weights and swap', () => {
    expect(GATE_STYLESHEET).toContain("font-family: 'Jost'");
    expect(GATE_STYLESHEET).toContain('font-weight: 100 900');
    expect(GATE_STYLESHEET).toContain('font-display: swap');
  });
});

describe('the font file', () => {
  it('is a WOFF2 file', () => {
    const bytes = readFileSync(FONT_FILE);
    expect(bytes.subarray(0, 4).toString('latin1')).toBe('wOF2');
  });
});
