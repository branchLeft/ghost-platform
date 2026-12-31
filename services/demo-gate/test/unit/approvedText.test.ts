import { describe, expect, it } from 'vitest';
import {
  arrivalNoticePage,
  arrivalPage,
  passphrasePage,
  type ArrivalNotice,
} from '../../src/page.js';
import { FONT_PATH, GATE_STYLESHEET } from '../../src/style.js';

// The approved wording, written out here as literal strings so a test that
// passes proves the page shows these exact lines and not whatever the code holds.
const GATE = {
  title: 'A PublicPress trial site',
  heading: 'This trial site is private.',
  label: 'The passphrase you were given',
  submit: 'Open the site',
  wrong: 'That passphrase did not open this site. Check it and try again.',
  tooMany: 'Too many tries. Wait 15 minutes, then try again.',
} as const;

const ARRIVAL_TEXT: Record<ArrivalNotice, string> = {
  DEMO_ARRIVAL_LINK_INVALID:
    'That link did not work. Part of it may be missing: open it again from our email.',
  DEMO_ARRIVAL_LINK_EXPIRED:
    'That link has expired. A link to your site lasts a short time and works once.',
  DEMO_ARRIVAL_LINK_USED: 'That link has already been used. A link works once.',
  DEMO_ARRIVAL_NOT_READY:
    'Your site is not ready yet. Wait a minute, then open the link again: it has not been used up.',
  DEMO_ARRIVAL_TOO_MANY_ATTEMPTS:
    'Too many tries. Wait a while, then open the link from our email again.',
};

const STYLE_ELEMENT = `<style>${GATE_STYLESHEET}</style>`;

describe('the passphrase page', () => {
  it('shows the approved tab title, heading, label and button', () => {
    const page = passphrasePage('/', null);
    expect(page).toContain(`<title>${GATE.title}</title>`);
    expect(page).toContain(`<h1>${GATE.heading}</h1>`);
    expect(page).toContain(`<label for="passphrase">${GATE.label}</label>`);
    expect(page).toContain(`<button type="submit">${GATE.submit}</button>`);
    expect(page).not.toContain('role="alert"');
  });

  it('shows the approved wrong-passphrase line in a notice', () => {
    expect(passphrasePage('/', 'DEMO_GATE_WRONG_PASSPHRASE')).toContain(
      `<p role="alert">${GATE.wrong}</p>`
    );
  });

  it('shows the approved too-many-tries line, with the 15-minute window', () => {
    expect(passphrasePage('/', 'DEMO_GATE_TOO_MANY_ATTEMPTS')).toContain(
      `<p role="alert">${GATE.tooMany}</p>`
    );
  });

  it('carries its one style element and no script, link or inline style attribute', () => {
    const page = passphrasePage('/', 'DEMO_GATE_WRONG_PASSPHRASE');
    expect(page).toContain(STYLE_ELEMENT);
    expect(page.match(/<style/gi)).toHaveLength(1);
    expect(page).not.toMatch(/<link/i);
    expect(page).not.toMatch(/<script/i);
    expect(page).not.toMatch(/\sstyle=/i);
  });
});

describe('the arrival pages', () => {
  it.each(Object.keys(ARRIVAL_TEXT) as ArrivalNotice[])(
    'shows the approved line for %s',
    (notice) => {
      expect(arrivalNoticePage(notice)).toContain(`<p role="alert">${ARRIVAL_TEXT[notice]}</p>`);
    }
  );

  it('keeps the ALL_CAPS placeholders the owner writes: title, heading, ready line, button', () => {
    const page = arrivalPage('tok');
    expect(page).toContain('<title>DEMO_ARRIVAL_TITLE</title>');
    expect(page).toContain('<h1>DEMO_ARRIVAL_HEADING</h1>');
    expect(page).toContain('<p>DEMO_ARRIVAL_READY</p>');
    expect(page).toContain('>DEMO_ARRIVAL_SUBMIT</button>');
  });

  it.each(Object.keys(ARRIVAL_TEXT) as ArrivalNotice[])(
    'shows the approved lock screen heading and line above %s',
    (notice) => {
      const page = arrivalNoticePage(notice);
      expect(page).toContain('<h1>A PublicPress trial site</h1>');
      expect(page).toContain('<p>We could not open your site.</p>');
      expect(page).not.toContain('DEMO_ARRIVAL_HEADING');
    }
  );

  it('carries the style element on every arrival page', () => {
    expect(arrivalPage('tok')).toContain(STYLE_ELEMENT);
    expect(arrivalNoticePage('DEMO_ARRIVAL_LINK_USED')).toContain(STYLE_ELEMENT);
  });
});

describe('no placeholder from the gate stays in any page', () => {
  it('leaves no DEMO_GATE_ name in any passphrase or arrival page', () => {
    const pages = [
      passphrasePage('/', null),
      passphrasePage('/', 'DEMO_GATE_WRONG_PASSPHRASE'),
      passphrasePage('/', 'DEMO_GATE_TOO_MANY_ATTEMPTS'),
      ...(Object.keys(ARRIVAL_TEXT) as ArrivalNotice[]).map((n) => arrivalNoticePage(n)),
    ];
    for (const page of pages) expect(page).not.toMatch(/DEMO_GATE_/);
  });
});

describe('the stylesheet', () => {
  it('uses no import, no remote address and no script-like construct, and its one url() is the font', () => {
    expect(GATE_STYLESHEET).not.toMatch(/@import/i);
    expect(GATE_STYLESHEET).not.toMatch(/expression\(/i);
    expect(GATE_STYLESHEET).not.toMatch(/<\/?style/i);
    expect([...GATE_STYLESHEET.matchAll(/url\(([^)]*)\)/gi)].map((m) => m[1])).toEqual([
      `'${FONT_PATH}'`,
    ]);
  });

  it('styles the page with the approved colours', () => {
    expect(GATE_STYLESHEET).toContain('--blue: #3255a4');
    expect(GATE_STYLESHEET).toContain('--pink: #ff48b0');
  });
});
