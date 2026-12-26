import { describe, expect, it } from 'vitest';
import { promotionStepsEnabled } from '../src/lifecycle/promotionPass.js';

describe('the promotion pass gate (LIFECYCLE_PROMOTION_STEPS)', () => {
  it('is on only for the exact value "on"', () => {
    expect(promotionStepsEnabled({ LIFECYCLE_PROMOTION_STEPS: 'on' })).toBe(true);
  });

  it.each([undefined, '', 'off', 'ON', 'On', 'yes', 'true', '1', ' on'])(
    'is off for %j',
    (value) => {
      expect(promotionStepsEnabled({ LIFECYCLE_PROMOTION_STEPS: value })).toBe(false);
    }
  );

  it('is off when the variable is absent altogether', () => {
    expect(promotionStepsEnabled({})).toBe(false);
  });
});
