import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const STYLESHEET = fileURLToPath(new URL('../static/shell.css', import.meta.url));

/** The declarations of the first rule whose selector list includes `selector`. */
function ruleBody(css: string, selector: string): string {
  const blocks = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)];
  const hit = blocks.find(([, sel = '']) =>
    sel
      .split(',')
      .map((s) => s.trim())
      .includes(selector)
  );
  return hit?.[2] ?? '';
}

describe('a disabled button in the console', () => {
  const css = readFileSync(STYLESHEET, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const disabled = ruleBody(css, 'button:disabled');

  it('has its own rule, so it is not drawn as the working blue button', () => {
    expect(disabled).not.toBe('');
    expect(disabled).toMatch(/background:\s*var\(--paper\)/);
    expect(disabled).not.toMatch(/var\(--blue\)/);
  });

  it('looks dashed and faded and shows the not-allowed cursor', () => {
    expect(disabled).toMatch(/outline:\s*2px dashed/);
    expect(disabled).toMatch(/opacity:\s*0\.5/);
    expect(disabled).toMatch(/cursor:\s*not-allowed/);
  });

  it('loses the hover, press and shadow looks of a working button', () => {
    expect(disabled).toMatch(/box-shadow:\s*none/);
    expect(disabled).toMatch(/transform:\s*none/);
    expect(css).toMatch(/button:disabled:hover/);
    expect(css).toMatch(/button:disabled:active/);
  });
});
