import { describe, expect, it } from 'vitest';
import { createNoAnswerCounter } from '../src/pictures/ask.js';
import { judgePrints } from '../src/pictures/judge-prints.js';
import { countersAnswer, createRefusalCounters } from '../src/pictures/refusals.js';
import { memorySource } from '../src/pictures/source.js';
import * as bytes from './support/picture-bytes.js';

// A match looks the same from outside as any other refusal of a picture we do not take (review
// High 8): it moves a counter, and the counters are exported.

describe('a match moves a counter, as any other refused picture does', () => {
  it('counts a listed picture in the not-taken kind', async () => {
    const counts = createRefusalCounters();
    const verdict = await judgePrints(memorySource(bytes.png()), {
      reader: async () => ({
        kind: 'read',
        prints: [{ hash: 'LEsRNAAAggBVSyxLETSCABE0LEsRNFVLETQsS14BETQ=', quality: 1 }],
      }),
      check: async () => 'refused',
      counts,
      readerNoAnswer: createNoAnswerCounter(),
      deadlineMs: 5000,
    });
    expect(verdict).toBe('refused');
    expect(counts.value('not-taken')).toBe(1);
  });
});

describe('the counters are exported', () => {
  it('answers every kind with its count, and names no picture', () => {
    const counts = createRefusalCounters();
    counts.count('not-taken');
    const answer = countersAnswer(counts);
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body)).toMatchObject({ 'not-taken': 1, 'queue-full': 0 });
  });
});
