import { describe, expect, it } from 'vitest';
import { arrivalNoticePage, type ArrivalNotice } from '../../src/page.js';
import { GATE_STYLESHEET } from '../../src/style.js';
import { parseTrialPageUrl, TRIAL_PAGE_SETTING } from '../../src/trialPage.js';

const TRIAL = 'https://portal.example/trial';

const NOTICES: readonly ArrivalNotice[] = [
  'DEMO_ARRIVAL_LINK_INVALID',
  'DEMO_ARRIVAL_LINK_EXPIRED',
  'DEMO_ARRIVAL_LINK_USED',
  'DEMO_ARRIVAL_NOT_READY',
  'DEMO_ARRIVAL_TOO_MANY_ATTEMPTS',
];

const APPROVED: Record<ArrivalNotice, string> = {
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

/** The approved lock screen top, and the notice page without any trial link, written out in full. */
function legacyNoticePage(notice: ArrivalNotice): string {
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
    `<meta name="robots" content="noindex, nofollow"><title>DEMO_ARRIVAL_TITLE</title><style>${GATE_STYLESHEET}</style></head>`,
    '<body>',
    '<main>',
    '<h1>A PublicPress trial site</h1>',
    '<p>We could not open your site.</p>',
    `<p role="alert">${APPROVED[notice]}</p>`,
    '</main>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

describe('the trial page setting', () => {
  it('is absent when unset or empty', () => {
    expect(parseTrialPageUrl(undefined)).toBeUndefined();
    expect(parseTrialPageUrl('')).toBeUndefined();
  });

  it('keeps a plain https address, in its normal form', () => {
    expect(parseTrialPageUrl(TRIAL)).toBe(TRIAL);
    expect(parseTrialPageUrl('https://portal.example')).toBe('https://portal.example/');
  });

  it.each([
    'http://portal.example/trial',
    'ftp://portal.example/trial',
    'javascript:alert(1)',
    'https://owner:secret@portal.example/trial',
    'https://portal.example/trial#top',
    'https://portal.example/trial?next=1',
    'https://portal.example/trial?',
    'https://portal.example/trial#',
    'https://portal.example/ trial',
    'https://portal.example/\u0007',
    'not an address',
  ])('refuses %j, naming the setting but never the value', (raw) => {
    let message = '';
    try {
      parseTrialPageUrl(raw);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain(TRIAL_PAGE_SETTING);
    expect(message).not.toContain(raw);
  });
});

describe('the notice page', () => {
  it('is byte for byte the bare notice when no address is given', () => {
    expect(arrivalNoticePage('DEMO_ARRIVAL_LINK_EXPIRED')).toBe(
      legacyNoticePage('DEMO_ARRIVAL_LINK_EXPIRED')
    );
    expect(arrivalNoticePage('DEMO_ARRIVAL_LINK_USED')).toBe(
      legacyNoticePage('DEMO_ARRIVAL_LINK_USED')
    );
    expect(arrivalNoticePage('DEMO_ARRIVAL_NOT_READY')).toBe(
      legacyNoticePage('DEMO_ARRIVAL_NOT_READY')
    );
  });

  it('links an expired and a used notice to the trial page', () => {
    for (const notice of ['DEMO_ARRIVAL_LINK_EXPIRED', 'DEMO_ARRIVAL_LINK_USED'] as const) {
      expect(arrivalNoticePage(notice, TRIAL)).toBe(
        legacyNoticePage(notice).replace(
          '</main>',
          `<p><a href="${TRIAL}">Your trial</a></p>\n</main>`
        )
      );
    }
  });

  it('never adds the link to any other notice', () => {
    for (const notice of NOTICES) {
      if (notice === 'DEMO_ARRIVAL_LINK_EXPIRED' || notice === 'DEMO_ARRIVAL_LINK_USED') continue;
      expect(arrivalNoticePage(notice, TRIAL)).toBe(arrivalNoticePage(notice));
    }
  });

  it('escapes the address with the page escaper', () => {
    const page = arrivalNoticePage('DEMO_ARRIVAL_LINK_USED', 'https://portal.example/a&b"c');
    expect(page).toContain('href="https://portal.example/a&amp;b&quot;c"');
  });
});
