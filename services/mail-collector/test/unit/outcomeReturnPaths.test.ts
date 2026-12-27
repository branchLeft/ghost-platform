import { describe, expect, it } from 'vitest';
import {
  OUTCOMES_RETURN_PATHS_ENV,
  parseOutcomeReturnPaths,
  returnPathFor,
} from '../../src/outcomeReturnPaths.js';

const TWO = 'trials.example=outcomes@trials.example,sites.example=outcomes@sites.example';

function refusal(raw: string): string {
  try {
    parseOutcomeReturnPaths(raw);
  } catch (error) {
    return (error as Error).message;
  }
  return '';
}

describe('parseOutcomeReturnPaths', () => {
  it('reads each domain=address pair into a map keyed by the normalised domain', () => {
    const paths = parseOutcomeReturnPaths(TWO);
    expect(paths).toBeInstanceOf(Map);
    expect([...paths!.entries()]).toEqual([
      ['trials.example', 'outcomes@trials.example'],
      ['sites.example', 'outcomes@sites.example'],
    ]);
  });

  it('reads an unset or empty setting as no paths at all', () => {
    expect(parseOutcomeReturnPaths(undefined)).toBeUndefined();
    expect(parseOutcomeReturnPaths('')).toBeUndefined();
  });

  it('takes a single pair, and any number of them', () => {
    expect([...parseOutcomeReturnPaths('a.example=o@a.example')!.keys()]).toEqual(['a.example']);
    expect(
      parseOutcomeReturnPaths('a.example=o@a.example,b.example=o@b.example,c.example=o@c.example')!
        .size
    ).toBe(3);
  });

  it('names the setting in every refusal', () => {
    for (const raw of ['trials.example', 'a.example=o@a.example,', '=o@a.example']) {
      expect(refusal(raw)).toContain(OUTCOMES_RETURN_PATHS_ENV);
    }
  });

  it('refuses a malformed pair: no equals sign, or more than one', () => {
    expect(refusal('trials.example')).toMatch(/malformed/);
    expect(refusal('trials.example=o@trials.example=x')).toMatch(/malformed/);
    expect(refusal('=o@trials.example')).toMatch(/malformed/);
    expect(refusal('trials.example=')).toMatch(/malformed/);
  });

  it('refuses a domain that is not a plain hostname, and names it', () => {
    expect(refusal('bad_domain!.example=o@bad.example')).toContain('bad_domain!.example');
    expect(refusal('-.example=o@-.example')).toContain('-.example');
    expect(refusal('a..example=o@a..example')).toContain('a..example');
  });

  it('refuses a domain listed twice, whatever its case or trailing dot, and names it', () => {
    expect(refusal('trials.example=o@trials.example,trials.example=p@trials.example')).toContain(
      'trials.example'
    );
    expect(refusal('trials.example=o@trials.example,Trials.Example.=p@trials.example')).toContain(
      'trials.example'
    );
  });

  it('refuses an address that is not exactly one plain mailbox', () => {
    expect(refusal('trials.example=Outcomes <o@trials.example>')).toContain('trials.example');
    expect(refusal('trials.example=o@trials.example;p@trials.example')).toContain('trials.example');
    expect(refusal('trials.example=not-an-address')).toContain('trials.example');
    expect(refusal('trials.example=o@trials.example.')).toContain('trials.example');
    expect(refusal('trials.example=o@@trials.example')).toContain('trials.example');
  });

  it('refuses an address whose domain is not exactly the domain it serves, and names the domain', () => {
    expect(refusal('trials.example=o@other.example')).toContain('trials.example');
    expect(refusal('trials.example=o@mail.trials.example')).toContain('trials.example');
    expect(refusal('sites.example=o@evilsites.example')).toContain('sites.example');
  });

  it('accepts an address in the same domain spelt in upper case', () => {
    expect(
      parseOutcomeReturnPaths('trials.example=Outcomes@TRIALS.example')!.get('trials.example')
    ).toBe('Outcomes@TRIALS.example');
  });
});

describe('returnPathFor', () => {
  const paths = parseOutcomeReturnPaths(TWO)!;

  it('matches a listed domain exactly', () => {
    expect(returnPathFor('trials.example', paths)).toBe('outcomes@trials.example');
  });

  it('matches a real subdomain of a listed domain', () => {
    expect(returnPathFor('news.trials.example', paths)).toBe('outcomes@trials.example');
    expect(returnPathFor('a.b.sites.example', paths)).toBe('outcomes@sites.example');
  });

  it('gives the longest listed match when two rows could match', () => {
    const nested = parseOutcomeReturnPaths(
      'sites.example=outcomes@sites.example,press.sites.example=outcomes@press.sites.example'
    )!;
    expect(returnPathFor('x.press.sites.example', nested)).toBe('outcomes@press.sites.example');
    expect(returnPathFor('press.sites.example', nested)).toBe('outcomes@press.sites.example');
    expect(returnPathFor('x.sites.example', nested)).toBe('outcomes@sites.example');
  });

  it('never matches a look-alike that merely ends with a listed domain', () => {
    expect(returnPathFor('evilsites.example', paths)).toBeUndefined();
    expect(returnPathFor('evil-trials.example', paths)).toBeUndefined();
    expect(returnPathFor('xsites.example', paths)).toBeUndefined();
  });

  it('matches upper case and a trailing dot in the given domain', () => {
    expect(returnPathFor('TRIALS.Example', paths)).toBe('outcomes@trials.example');
    expect(returnPathFor('News.Sites.example.', paths)).toBe('outcomes@sites.example');
  });

  it('gives undefined for any other domain, a parent of a listed one, or no domain', () => {
    expect(returnPathFor('other.example', paths)).toBeUndefined();
    expect(returnPathFor('example', paths)).toBeUndefined();
    expect(returnPathFor(undefined, paths)).toBeUndefined();
    expect(returnPathFor('', paths)).toBeUndefined();
    expect(returnPathFor('bad_domain!.example', paths)).toBeUndefined();
  });

  it('gives undefined when no paths are set at all', () => {
    expect(returnPathFor('trials.example', undefined)).toBeUndefined();
  });
});
