import { describe, expect, it } from 'vitest';
import { DEMO_EXPLAINER_WORDING } from '../src/frontdoor/demoRequestPage.js';
import {
  placeShare,
  renderWaitingPage,
  tilesFor,
  type PlaceInput,
} from '../src/frontdoor/waitingPage.js';

const START = new Date('2026-12-01T00:00:00.000Z');
const END = new Date('2026-12-08T00:00:00.000Z');
const NOW = new Date('2026-12-04T12:00:00.000Z');

function held(termStart: Date, termEnd: Date): PlaceInput {
  return { kind: 'held', termStart, termEnd };
}

describe('placeShare', () => {
  it('is 0 at the start, half at the middle, 1 at the end and clamped beyond', () => {
    expect(placeShare(START, END, START)).toBe(0);
    expect(placeShare(START, END, new Date('2026-12-04T12:00:00.000Z'))).toBe(0.5);
    expect(placeShare(START, END, END)).toBe(1);
    expect(placeShare(START, END, new Date('2026-12-20T00:00:00.000Z'))).toBe(1);
    expect(placeShare(START, END, new Date('2026-11-01T00:00:00.000Z'))).toBe(0);
  });

  it('is 1 for a term that has no length', () => {
    expect(placeShare(START, START, NOW)).toBe(1);
  });
});

describe('tilesFor', () => {
  it('orders held places by the day they are due, and puts places with no time last', () => {
    const later = held(START, new Date('2026-12-20T00:00:00.000Z'));
    const sooner = held(START, new Date('2026-12-06T00:00:00.000Z'));
    const tiles = tilesFor([later, { kind: 'opaque' }, sooner], NOW);
    expect(tiles.map((tile) => tile.dueDay)).toEqual(['2026-12-06', '2026-12-20', null]);
    expect(tiles[2]).toEqual({ kind: 'taken', sharePassed: null, dueDay: null });
  });

  it('gives a free place no time at all', () => {
    expect(tilesFor([{ kind: 'free' }], NOW)).toEqual([
      { kind: 'free', sharePassed: null, dueDay: null },
    ]);
  });

  it('rounds the share to a whole percentage', () => {
    const [tile] = tilesFor([held(START, END)], new Date('2026-12-02T08:00:00.000Z'));
    expect(tile?.sharePassed).toBe(0.19);
  });
});

describe('renderWaitingPage', () => {
  it('shows the visitor their own place and one tile per place offered', () => {
    const html = renderWaitingPage({
      position: 2,
      places: [held(START, END), { kind: 'opaque' }, held(START, END)],
      now: NOW,
    });
    expect(html).toContain('Your position in the queue 2');
    expect(html.match(/<li data-place=/g)).toHaveLength(3);
    expect(html.match(/<time /g)).toHaveLength(2);
  });

  it('says the approved words, verbatim, for the heading, the queue and the places', () => {
    const html = renderWaitingPage({ position: 1, places: [held(START, END)], now: NOW });
    for (const words of [
      '<h1>Every trial place is taken.</h1>',
      'We have your answers. We will make your site as soon as a place is free, and email you the link.',
      'Your position in the queue 1',
      '<h2>The six trial places</h2>',
      'These are the days each place is due to be free. A trial can end sooner, or be extended once by 7 days, so your date can change. This page keeps up with it.',
      'Expected date <time datetime="2026-12-08">',
      'As soon as a place is cleared, it goes to the next person in the queue.',
    ]) {
      expect(html).toContain(words);
    }
  });

  it('says the approved trial limit once, on the way in', () => {
    const html = renderWaitingPage({ position: 1, places: [{ kind: 'free' }], now: NOW });
    expect(html.split(DEMO_EXPLAINER_WORDING)).toHaveLength(2);
    expect(html).toContain(DEMO_EXPLAINER_WORDING);
  });

  it('never shows a place with a time when it is frozen or being reset', () => {
    const html = renderWaitingPage({ position: 1, places: [{ kind: 'opaque' }], now: NOW });
    expect(html).toContain('PLACE_TAKEN_LABEL');
    expect(html).not.toContain('<time');
    expect(html).not.toContain('<progress');
  });

  it('carries only counts, times and percentages, never identity', () => {
    const html = renderWaitingPage({
      position: 1,
      places: [held(START, END)],
      now: NOW,
    });
    expect(html).toContain('<time datetime="2026-12-08">2026-12-08</time>');
    expect(html).toContain('<progress value="0.5" max="1">50</progress>');
    expect(html).not.toMatch(/@|https?:|https:\/\//);
  });

  it('refuses a position that is not a whole number from one up', () => {
    expect(() => renderWaitingPage({ position: 0, places: [], now: NOW })).toThrow(RangeError);
    expect(() => renderWaitingPage({ position: 1.5, places: [], now: NOW })).toThrow(RangeError);
  });
});
