import { describe, expect, it } from 'vitest';
import { loadLiveNames, promotionSourceFromFacts, type FactReader } from '../src/lifecycle/controllerFacts.js';

function reader(overrides: Partial<FactReader> = {}): FactReader {
  return {
    promotedRequests: async () => [{ demoId: 'd1', requestId: 'r1' }],
    liveNames: async () => ['abc'],
    ...overrides,
  };
}

describe('controller facts read by the worker', () => {
  it('lists each PROMOTED fact as a PROMOTED promotion', async () => {
    const source = promotionSourceFromFacts(reader());
    expect(await source.promotions()).toEqual([{ demoId: 'd1', requestId: 'r1', state: 'PROMOTED' }]);
  });

  it('a PROMOTED read that fails throws, so nothing is acted on', async () => {
    const source = promotionSourceFromFacts(
      reader({ promotedRequests: async () => Promise.reject(new Error('down')) })
    );
    await expect(source.promotions()).rejects.toThrow('down');
  });

  it('matches a live name exactly: whole, and case kept', async () => {
    const publishes = await loadLiveNames(reader({ liveNames: async () => ['abc'] }));
    expect(await publishes('abc')).toBe(true);
    expect(await publishes('abcd')).toBe(false);
    expect(await publishes('ab')).toBe(false);
    expect(await publishes('ABC')).toBe(false);
  });

  it('an unreadable live-name answer throws before any name is checked', async () => {
    await expect(
      loadLiveNames(reader({ liveNames: async () => Promise.reject(new Error('down')) }))
    ).rejects.toThrow('down');
  });
});
