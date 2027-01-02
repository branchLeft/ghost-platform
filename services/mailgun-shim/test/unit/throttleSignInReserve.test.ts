import { describe, expect, it } from 'vitest';
import { SIGN_IN_RESERVED_PER_HOUR, createThrottle } from '../../src/throttle.js';

// One hour of refill fills a 50-an-hour bucket to its cap. Sign-in mail
// (transactional) may use every token; newsletters (bulk) may use only the
// tokens above the reserve, so a busy newsletter hour cannot starve a sign-in link.
describe('throttle sign-in reserve', () => {
  it('reserves 10 of 50 an hour for sign-in mail, so bulk stops at 40', () => {
    let clock = 0;
    const throttle = createThrottle({ envMessagesPerHour: 50, now: () => clock });
    clock += 3600;

    expect(SIGN_IN_RESERVED_PER_HOUR).toBe(10);
    let bulk = 0;
    while (throttle.tryTake('bulk')) bulk += 1;
    expect(bulk).toBe(40);

    let transactional = 0;
    while (throttle.tryTake('transactional')) transactional += 1;
    expect(transactional).toBe(10);
  });

  it('keeps the total at the configured rate', () => {
    let clock = 0;
    const throttle = createThrottle({ envMessagesPerHour: 50, now: () => clock });
    clock += 3600;
    let total = 0;
    while (throttle.tryTake('transactional')) total += 1;
    expect(total).toBe(50);
  });

  it('honours an explicit reserve option', () => {
    let clock = 0;
    const throttle = createThrottle({
      envMessagesPerHour: 50,
      signInReservedPerHour: 0,
      now: () => clock,
    });
    clock += 3600;
    let bulk = 0;
    while (throttle.tryTake('bulk')) bulk += 1;
    expect(bulk).toBe(50);
  });
});
