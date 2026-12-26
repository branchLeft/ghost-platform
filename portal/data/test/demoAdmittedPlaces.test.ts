import { describe, expect, it } from 'vitest';
import { ADMITTED_DEMOS, SLOT_COUNT } from '../src/demoStates.js';

/**
 * The places the demo worker is given on demo1: `LIFECYCLE_SLOTS` in
 * shared-infra's control_plane role (slots 1 to 5; slot 0 is held by the demo
 * started by hand). shared-infra pins the same list in its own test; change
 * both together.
 */
const WORKER_PLACES: readonly number[] = [1, 2, 3, 4, 5];

describe('admitted demos', () => {
  it('admits no more trials than the demo worker has places (#6128)', () => {
    expect(ADMITTED_DEMOS).toBe(WORKER_PLACES.length);
  });

  it('keeps every worker place inside the slot range', () => {
    for (const slot of WORKER_PLACES) expect(slot).toBeLessThan(SLOT_COUNT);
  });
});
