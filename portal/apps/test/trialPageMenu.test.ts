import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const STYLESHEET = readFileSync(new URL('../static/shell.css', import.meta.url), 'utf8');

/** The `order` the stylesheet gives a menu link, or undefined when it gives it none. */
function orderOf(href: string): number | undefined {
  const match = new RegExp(`header > nav > a\\[href='${href}'\\] \\{\\s*order: (\\d+);`).exec(
    STYLESHEET
  );
  return match === null ? undefined : Number(match[1]);
}

describe('the portal menu order', () => {
  it('gives the trial guide an order, so it does not rise above Home', () => {
    // An unordered link takes order 0, which puts it before Home (order 1).
    const guide = orderOf('/explainer');
    expect(guide).toBeDefined();
    expect(guide).toBeGreaterThan(orderOf('/') ?? Number.POSITIVE_INFINITY);
  });
});
