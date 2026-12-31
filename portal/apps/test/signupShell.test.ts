import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { renderPage } from '../src/shell/html.js';
import { staticFile } from '../src/shell/staticFiles.js';

const STYLESHEET = fileURLToPath(new URL('../static/shell.css', import.meta.url));
const css = readFileSync(STYLESHEET, 'utf8');

describe('the shell brand', () => {
  it('draws the wordmark from the served SVG, not plain text', () => {
    const html = renderPage({ title: 'PublicPress', nav: [], signOutLabel: 'Sign out', body: '' });
    expect(html).toContain('<img src="/wordmark.svg" alt="PublicPress"');
    expect(html).not.toContain('<strong>PublicPress</strong>');
  });

  it('serves the wordmark as an SVG file from the static table', () => {
    const file = staticFile('/wordmark.svg');
    expect(file?.type).toBe('image/svg+xml');
    expect(file?.body.toString('utf8')).toContain('aria-label="PublicPress"');
  });
});

describe('the signup stylesheet', () => {
  it('styles the four-step list when a step is marked current', () => {
    expect(css).toMatch(/ol:has\(> li\[aria-current\]\)\s*\{/);
  });

  it('keeps the yellow pill to the https site address, not every lone link', () => {
    expect(css).not.toMatch(/h1 \+ p \+ p > a:only-child\s*\{/);
    expect(css).toMatch(/h1 \+ p \+ p > a\[href\^='https:\/\/'\]:only-child\s*\{/);
  });
});
