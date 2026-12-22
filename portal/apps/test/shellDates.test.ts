import { describe, expect, it } from 'vitest';
import { formatDate, timeElement } from '../src/shell/dates.js';
import { renderErasure } from '../src/shell/erasureHtml.js';
import { renderHealth } from '../src/shell/healthHtml.js';
import { renderSupportAccess } from '../src/shell/supportAccessHtml.js';
import { renderDocument, renderDocuments } from '../src/shell/documentsHtml.js';

const AT = new Date('2027-01-15T12:00:00.000Z');
const WORDS = '15 Jan 2027, 12:00 UTC';

describe('formatDate', () => {
  it('reads a date as words, in UTC', () => {
    expect(formatDate(AT)).toBe(WORDS);
  });

  it('is UTC whatever the reader zone: an instant at the day boundary keeps its UTC day', () => {
    expect(formatDate(new Date('2027-01-14T23:30:00.000Z'))).toBe('14 Jan 2027, 23:30 UTC');
  });
});

describe('timeElement', () => {
  it('shows the words and keeps the ISO form only in the datetime attribute', () => {
    const html = timeElement(AT);
    expect(html).toBe(`<time datetime="2027-01-15T12:00:00.000Z">${WORDS}</time>`);
    expect(html.replace(/datetime="[^"]*"/, '')).not.toContain('T12:00');
  });
});

describe('the portal pages print dates as words', () => {
  it('erasure: requested and key-destroyed dates are words', () => {
    const html = renderErasure({
      state: 'key_destroyed',
      requestedAt: AT,
      keyDestroyedAt: AT,
      residual: { aroundDays: 30, upperBoundDays: null, reason: 'ANCHOR_DUMP_NEVER_PRUNED' },
    });
    expect(html.match(new RegExp(WORDS, 'g'))).toHaveLength(2);
    expect(html).not.toMatch(/>2027-01-15T/);
  });

  it('support access: the deadline is words', () => {
    const html = renderSupportAccess({ state: 'open', deadline: AT }, null);
    expect(html).toContain(WORDS);
    expect(html).not.toMatch(/>2027-01-15T/);
  });

  it('health: a mismatch date is words, not a ten-character slice', () => {
    const html = renderHealth({
      health: 'healthy',
      reportedVersion: '6.55.0',
      versionMatch: false,
      mismatchSince: AT,
    });
    expect(html).toContain(WORDS);
    expect(html).not.toContain('>2027-01-15<');
  });

  it('documents: the effective date and an acceptance date are words', () => {
    const document = {
      kind: 'terms',
      version: 2,
      title: 'T',
      body: 'B',
      entries: [],
      effectiveAt: AT,
    };
    const html = renderDocument(document, false);
    expect(html).toContain(WORDS);
    expect(html).not.toMatch(/>2027-01-15</);
    const history = renderDocuments(
      [document],
      new Set(),
      [{ kind: 'terms', version: 1, acceptedBy: 'someone', acceptedAt: AT }],
      []
    );
    expect(history).toContain(WORDS);
    expect(history).not.toMatch(/>2027-01-15</);
  });
});
