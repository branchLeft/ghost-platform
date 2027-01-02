import { describe, expect, it } from 'vitest';
import { prospectWiring } from '../src/lifecycle/prospectWiring.js';

const accepts = (address: string): boolean => address.endsWith('@example.com');

const PAGE = 'https://start.example.org/trial';

describe('prospectWiring', () => {
  it.each([
    ['the arrival setting', undefined, PAGE],
    ['the trial page address', accepts, undefined],
  ])('passes no prospect sender without %s', (_name, rule, page) => {
    let made = 0;
    const wiring = prospectWiring(rule, page, () => {
      made += 1;
      return 'sender';
    });
    expect(wiring).toEqual({});
    expect(made).toBe(0);
  });

  it('passes the accept rule and a sender made with the trial page address', () => {
    const wiring = prospectWiring(accepts, PAGE, (page) => `sender for ${page}`);
    expect(wiring.sendToProspect).toBe(`sender for ${PAGE}`);
    expect(wiring.acceptsProspect).toBe(accepts);
  });
});
