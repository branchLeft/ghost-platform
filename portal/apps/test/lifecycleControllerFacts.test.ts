import { describe, expect, it } from 'vitest';
import {
  UnknownNameError,
  loadLiveNames,
  promotionSourceFromFacts,
  type FactReader,
} from '../src/lifecycle/controllerFacts.js';

function reader(overrides: Partial<FactReader> = {}): FactReader {
  return {
    promotedRequests: async () => [{ demoId: 'd1', requestId: 'r1' }],
    nameStates: async () =>
      new Map([
        ['abc', 'published' as const],
        ['old', 'withdrawn' as const],
      ]),
    ...overrides,
  };
}

describe('controller facts read by the worker', () => {
  it('lists each PROMOTED fact as a PROMOTED promotion', async () => {
    const source = promotionSourceFromFacts(reader());
    expect(await source.promotions()).toEqual([
      { demoId: 'd1', requestId: 'r1', state: 'PROMOTED' },
    ]);
  });

  it('a PROMOTED read that fails throws, so nothing is acted on', async () => {
    const source = promotionSourceFromFacts(
      reader({ promotedRequests: async () => Promise.reject(new Error('down')) })
    );
    await expect(source.promotions()).rejects.toThrow('down');
  });

  it('matches a name exactly: whole, and case kept', async () => {
    const publishes = await loadLiveNames(reader());
    expect(await publishes('abc')).toBe(true);
    await expect(publishes('abcd')).rejects.toThrow(UnknownNameError);
    await expect(publishes('ab')).rejects.toThrow(UnknownNameError);
    await expect(publishes('ABC')).rejects.toThrow(UnknownNameError);
  });

  it('a withdrawn name is not published', async () => {
    expect(await (await loadLiveNames(reader()))('old')).toBe(false);
  });

  it('a name with no fact is unknown, and refuses', async () => {
    const publishes = await loadLiveNames(reader());
    await expect(publishes('never-seen')).rejects.toThrow(UnknownNameError);
  });

  it('an unreadable name answer throws before any name is checked', async () => {
    await expect(
      loadLiveNames(reader({ nameStates: async () => Promise.reject(new Error('down')) }))
    ).rejects.toThrow('down');
  });
});
