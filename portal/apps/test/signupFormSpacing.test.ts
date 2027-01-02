import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const css = readFileSync(fileURLToPath(new URL('../static/shell.css', import.meta.url)), 'utf8');

describe('the signup form spacing', () => {
  it('styles the four-step list when a step is marked current', () => {
    expect(css).toMatch(/ol:has\(> li\[aria-current\]\)\s*\{/);
  });

  it('keeps the yellow pill to the https site address, not every lone link', () => {
    expect(css).not.toMatch(/h1 \+ p \+ p > a:only-child\s*\{/);
    expect(css).toMatch(/h1 \+ p \+ p > a\[href\^='https:\/\/'\]:only-child\s*\{/);
  });
});
