import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { renderEssentialsSent } from '../src/tenant/promotionPages.js';

const STYLESHEET = fileURLToPath(new URL('../static/shell.css', import.meta.url));

describe('the Essentials welcome', () => {
  const html = renderEssentialsSent();
  const css = readFileSync(STYLESHEET, 'utf8');

  it('carries the approved welcome words, the approved line and the approved button', () => {
    expect(html).toContain('Welcome to PublicPress!');
    expect(html).toContain(
      'Your request is with us. We look at every one ourselves, then email you an invoice.'
    );
    expect(html).toContain('Back to your site');
  });

  it('keeps the page-below heading the journey and the existing tests read', () => {
    expect(html).toContain('<h1>Your request.</h1>');
  });

  it('draws the logo from the design: the P mark in pink and paper', () => {
    for (const id of ['logo-pink', 'logo-paper']) {
      expect(html).toContain(`<svg id="${id}"`);
    }
    expect(html).toContain('fill="#ff48b0"');
    expect(html).toContain('fill="#fafaf7"');
  });

  it('has no script, no style element and no inline style attribute, so the default-src none policy holds', () => {
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/<style/i);
    expect(html).not.toMatch(/\sstyle=/i);
  });

  it('leaves the welcome after a few seconds, so the page below is usable', () => {
    expect(css).toMatch(/#welcome \{[^}]*animation: welcome-away/);
    expect(css).toMatch(/@keyframes welcome-away \{\s*to \{\s*visibility: hidden;/);
  });

  it('stands still under prefers-reduced-motion', () => {
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*#welcome \* \{\s*animation: none !important;/
    );
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{\s*#welcome > i \{\s*display: none;/
    );
  });
});

describe('the submit splash follows the current design: no yellow shadow, a yellow underline', () => {
  const html = renderEssentialsSent();
  const css = readFileSync(STYLESHEET, 'utf8');

  it('draws the P in two layers, with no yellow offset layer behind it', () => {
    expect(html).not.toContain('id="logo-yellow"');
    expect(html).not.toContain('fill="#ffe800"');
    expect(html).toContain('<svg id="logo-pink"');
    expect(html).toContain('<svg id="logo-paper"');
  });

  it('has a yellow underline under the title that animates in', () => {
    expect(css).toMatch(/#welcome-title::after \{[^}]*background: var\(--yellow\)/);
    expect(css).toMatch(/#welcome-title::after \{[^}]*transform: scaleX\(0\)/);
    expect(css).toMatch(/#welcome-title::after \{[^}]*animation: underline-in/);
    expect(css).toMatch(/@keyframes underline-in \{\s*to \{\s*transform: scaleX\(1\);/);
  });

  it('shows the underline in its final place under reduced motion', () => {
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*#welcome-title::after \{\s*transform: none;\s*animation: none;/
    );
  });

  it('has no yellow box-shadow anywhere in the splash', () => {
    const welcomeRules = css.match(/#welcome[^{]*\{[^}]*\}/g) ?? [];
    for (const rule of welcomeRules) {
      expect(rule).not.toMatch(/box-shadow:[^;]*var\(--yellow\)/);
    }
  });
});
