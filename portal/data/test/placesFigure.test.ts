import { describe, expect, it } from 'vitest';
import { readPlacesFigure, type EstateSettings } from '../src/estatePlacement.js';

const settings = (hosts: string[], perHostLimit: number): EstateSettings => ({
  hosts,
  perHostLimit,
  mediaBucket: 'bucket',
  imageDigest: `sha256:${'a'.repeat(64)}`,
  mediaMode: 'gateway',
});

const counts =
  (table: Record<string, number>) =>
  async (host: string): Promise<number> => {
    const count = table[host];
    if (count === undefined) throw new Error('no such host');
    return count;
  };

describe('readPlacesFigure', () => {
  it('reads 2 then 1 on one host as one approval takes a place', async () => {
    const estate = settings(['a.example'], 3);
    expect(await readPlacesFigure(estate, counts({ 'a.example': 1 }))).toEqual({
      kind: 'figure',
      free: 2,
      total: 3,
    });
    expect(await readPlacesFigure(estate, counts({ 'a.example': 2 }))).toEqual({
      kind: 'figure',
      free: 1,
      total: 3,
    });
  });

  it('sums the free places across shared hosts', async () => {
    const estate = settings(['a.example', 'b.example'], 4);
    expect(await readPlacesFigure(estate, counts({ 'a.example': 4, 'b.example': 1 }))).toEqual({
      kind: 'figure',
      free: 3,
      total: 8,
    });
  });

  it('shows zero free when every host is full', async () => {
    const estate = settings(['a.example', 'b.example'], 2);
    expect(await readPlacesFigure(estate, counts({ 'a.example': 2, 'b.example': 2 }))).toEqual({
      kind: 'figure',
      free: 0,
      total: 4,
    });
  });

  it('takes a count above the limit as full, never as negative places', async () => {
    const estate = settings(['a.example'], 2);
    expect(await readPlacesFigure(estate, counts({ 'a.example': 5 }))).toEqual({
      kind: 'figure',
      free: 0,
      total: 2,
    });
  });

  it('is unreadable when the reader throws, with no partial figure', async () => {
    const estate = settings(['a.example', 'b.example'], 2);
    expect(await readPlacesFigure(estate, counts({ 'a.example': 1 }))).toEqual({
      kind: 'unreadable',
    });
  });

  it('is unreadable for a count that is negative, fractional or not a number', async () => {
    const estate = settings(['a.example'], 2);
    for (const bad of [-1, 1.5, Number.NaN]) {
      expect(await readPlacesFigure(estate, async () => bad)).toEqual({ kind: 'unreadable' });
    }
  });
});
