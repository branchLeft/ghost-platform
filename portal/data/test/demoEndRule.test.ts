import { describe, expect, it } from 'vitest';
import { EndRefusedError, assertEndAllowed } from '../src/demoLifecycle.js';
import { DEMO_STATES } from '../src/demoStates.js';

// The prospect may end a trial on request only while it is LIVE or EXTENDED.
// EXPIRING is already on its way out, and every other state holds no slot the
// prospect can give up.

describe('assertEndAllowed', () => {
  it.each(['LIVE', 'EXTENDED'] as const)('allows an end on request in %s', (state) => {
    expect(() => assertEndAllowed('demo', state)).not.toThrow();
  });

  it.each(DEMO_STATES.filter((state) => state !== 'LIVE' && state !== 'EXTENDED'))(
    'refuses an end on request in %s',
    (state) => {
      const attempt = (): void => assertEndAllowed('demo', state);
      expect(attempt).toThrow(EndRefusedError);
      expect(attempt).toThrow('can be ended on request only while LIVE or EXTENDED');
    }
  );

  it('names the demo and the state reason on the refusal', () => {
    try {
      assertEndAllowed('demo-7', 'EXPIRING');
      expect.fail('an end in EXPIRING must be refused');
    } catch (error) {
      expect(error).toBeInstanceOf(EndRefusedError);
      const refusal = error as EndRefusedError;
      expect(refusal.demoId).toBe('demo-7');
      expect(refusal.reason).toBe('state');
      expect(refusal.name).toBe('EndRefusedError');
    }
  });
});
