import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { renderDemoRequestForm } from '../src/frontdoor/demoRequestPage.js';
import { renderAccountForm } from '../src/frontdoor/accountPage.js';

const css = readFileSync(fileURLToPath(new URL('../static/shell.css', import.meta.url)), 'utf8');

describe('the signup form spacing', () => {
  it('keeps the required star on the same line as its label text', () => {
    const demo = renderDemoRequestForm({
      themes: [],
      fonts: [],
      outletTypes: [],
      platforms: [],
      logos: false,
    });
    expect(demo).not.toMatch(/<label>[^<]*<span class="required"/);
    expect(demo).toMatch(/<label><span>[^<]*<span class="required"/);
    const account = renderAccountForm();
    expect(account).not.toMatch(/<label>[^<]*<span class="required"/);
    expect(account).toMatch(/<label><span>[^<]*<span class="required"/);
  });

  it('styles the four-step list when a step is marked current', () => {
    expect(css).toMatch(/ol:has\(> li\[aria-current\]\)\s*\{/);
  });

  it('keeps the yellow pill to the https site address, not every lone link', () => {
    expect(css).not.toMatch(/h1 \+ p \+ p > a:only-child\s*\{/);
    expect(css).toMatch(/h1 \+ p \+ p > a\[href\^='https:\/\/'\]:only-child\s*\{/);
  });
});
