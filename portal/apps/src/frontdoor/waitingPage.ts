import { escapeHtml } from '../shell/html.js';
import { DEMO_EXPLAINER_WORDING } from './demoRequestPage.js';

/**
 * The page a visitor sees while every trial place is taken. It gives their own
 * place in line and one tile per place offered, each with how much of its term
 * has gone and the day it is due to end. Tiles are ordered by due day, which
 * says nothing about who holds which place. No place carries any identity:
 * a frozen or resetting place shows only as taken, with no time.
 *
 * Every word is an ALL_CAPS placeholder for the owner's copy.
 */

export type PlaceInput =
  | { readonly kind: 'held'; readonly termStart: Date; readonly termEnd: Date }
  | { readonly kind: 'opaque' }
  | { readonly kind: 'free' };

export interface PlaceTile {
  readonly kind: 'taken' | 'free';
  /** Whole-number share of the term passed, as a fraction 0 to 1; null when no time is shown. */
  readonly sharePassed: number | null;
  /** The UTC day the term is due to end, YYYY-MM-DD; null when no time is shown. */
  readonly dueDay: string | null;
}

export interface WaitingPageInput {
  /** The visitor's own place in line, from 1. */
  readonly position: number;
  readonly places: readonly PlaceInput[];
  readonly now: Date;
}

/** The share of a term that has passed at `now`, clamped to 0 to 1 and rounded to two places. */
export function placeShare(termStart: Date, termEnd: Date, now: Date): number {
  const length = termEnd.getTime() - termStart.getTime();
  if (length <= 0) return 1;
  const raw = (now.getTime() - termStart.getTime()) / length;
  const clamped = Math.min(1, Math.max(0, raw));
  return Math.round(clamped * 100) / 100;
}

function dueDayOf(termEnd: Date): string {
  return termEnd.toISOString().slice(0, 10);
}

/** One tile per place, held places first in the order they are due, then the rest. */
export function tilesFor(places: readonly PlaceInput[], now: Date): PlaceTile[] {
  const held = places
    .flatMap((place) =>
      place.kind === 'held'
        ? [
            {
              termEnd: place.termEnd,
              tile: {
                kind: 'taken' as const,
                sharePassed: placeShare(place.termStart, place.termEnd, now),
                dueDay: dueDayOf(place.termEnd),
              },
            },
          ]
        : []
    )
    .sort((a, b) => a.termEnd.getTime() - b.termEnd.getTime())
    .map((entry) => entry.tile);
  const rest = places.flatMap((place): PlaceTile[] => {
    if (place.kind === 'held') return [];
    if (place.kind === 'free') return [{ kind: 'free', sharePassed: null, dueDay: null }];
    return [{ kind: 'taken', sharePassed: null, dueDay: null }];
  });
  return [...held, ...rest];
}

function renderTile(tile: PlaceTile): string {
  if (tile.kind === 'free') return '<li data-place="free">PLACE_FREE_LABEL</li>';
  if (tile.sharePassed === null || tile.dueDay === null) {
    return '<li data-place="taken">PLACE_TAKEN_LABEL</li>';
  }
  const percent = Math.round(tile.sharePassed * 100);
  return (
    `<li data-place="taken">PLACE_TAKEN_LABEL ` +
    `<progress value="${tile.sharePassed}" max="1">${percent}</progress> ` +
    `Expected date <time datetime="${tile.dueDay}">${tile.dueDay}</time></li>`
  );
}

/** The waiting page's markup. The visitor's position is the only personal fact on it. */
export function renderWaitingPage(input: WaitingPageInput): string {
  if (!Number.isInteger(input.position) || input.position < 1) {
    throw new RangeError('the waiting position is a whole number from 1');
  }
  const tiles = tilesFor(input.places, input.now).map(renderTile).join('');
  return (
    '<h1>Every trial place is taken.</h1>' +
    '<p>We have your answers. We will make your site as soon as a place is free, and email you the link.</p>' +
    // The same trial limit the form and the sign-up pop-up state, said on the way in.
    `<p>${escapeHtml(DEMO_EXPLAINER_WORDING)}</p>` +
    `<p>Your position in the queue ${input.position}</p>` +
    '<h2>The six trial places</h2>' +
    '<p>These are the days each place is due to be free. A trial can end sooner, or be extended once by 7 days, so your date can change. This page keeps up with it.</p>' +
    `<ul>${tiles}</ul>` +
    '<p>As soon as a place is cleared, it goes to the next person in the queue.</p>'
  );
}
