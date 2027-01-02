import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { renderAccountForm } from '../src/frontdoor/accountPage.js';

const css = readFileSync(fileURLToPath(new URL('../static/shell.css', import.meta.url)), 'utf8');

/** The declarations of the rule whose selector list includes `selector`. */
function bodyOf(selector: string): string {
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)];
  // A selector may follow a comment in the same run of text, so the comment is cut off first.
  const hit = rules.find(([, selectors]) =>
    selectors!
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split(',')
      .some((s) => s.trim() === selector)
  );
  return hit?.[2] ?? '';
}

// A label is a grid, so its text and its required star fell onto rows of their own. A label that
// holds a star now flows as a block: the words and the star share a line, the field sits below.
describe('the required star on a signup label', () => {
  it('keeps the star on the same line as its words', () => {
    expect(renderAccountForm()).toMatch(/<label>[^<]*<span class="required"/);
    expect(bodyOf('label:has(> .required)')).toMatch(/display:\s*block/);
  });

  it('sets the field below the words at the grid gap, full width', () => {
    const field = bodyOf('label:has(> .required) > input');
    expect(field).toMatch(/display:\s*block/);
    expect(field).toMatch(/margin-top:\s*0\.35rem/);
  });

  it('leaves tick boxes and choices as they are', () => {
    expect(bodyOf("label:has(> input[type='checkbox'])")).toMatch(/display:\s*flex/);
  });
});
