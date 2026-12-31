import { describe, expect, it } from 'vitest';
import { prospectWiring } from '../src/lifecycle/prospectWiring.js';

const accepts = (address: string): boolean => address.endsWith('@example.com');

describe('prospectWiring', () => {
  it('passes no prospect sender when the arrival setting is absent', () => {
    let made = 0;
    const wiring = prospectWiring(undefined, () => {
      made += 1;
      return 'sender';
    });
    expect(wiring).toEqual({});
    expect(made).toBe(0);
  });

  it('passes the sender and the accept rule when the arrival setting is set, with no trial page address', () => {
    const wiring = prospectWiring(accepts, () => 'sender');
    expect(wiring.sendToProspect).toBe('sender');
    expect(wiring.acceptsProspect).toBe(accepts);
  });
});
