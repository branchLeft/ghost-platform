import { describe, expect, it } from 'vitest';
import { demoOriginForms, demoOriginPattern, replaceDemoOrigins } from '../../src/demoOrigin.js';
import { addressProblems } from '../../src/siteImportGuard.js';

const DEMO = 'https://demo.example/';
const ORIGINS = demoOriginForms(DEMO);
const PLACEHOLDER = '__GHOST_URL__';
const MEDIA = 'https://media.tenant.example/tenant-prefix';

/** Each sample is a demo link or a near miss, inside JSON, HTML or plain text. */
const SAMPLES: [text: string, isDemo: boolean][] = [
  ['see https://demo.example, or more', true],
  ['see https://demo.example. Then', true],
  ['see https://demo.example.', true],
  ['(https://demo.example)', true],
  ['"https://demo.example/story"', true],
  ['<a href="https://demo.example">x</a>', true],
  ['{"u":"https:\\/\\/demo.example\\/x"}', false],
  ['{"u":"https://demo.example\\/x"}', true],
  ['https://demo.example!', true],
  ['https://demo.example;', true],
  ['https://demo.example:2368/x', true],
  ['https://demo.example.com/story', false],
  ['https://demo.example-two/story', false],
  ['https://my-demo.example/story', false],
  ['https://demo.example.co.uk', false],
  ['https://demo.example1/x', false],
  ['https://demo.example.1x', false],
];

describe('one matcher for the rewrite and the final check', () => {
  it.each(SAMPLES)('agrees on %j', (text, isDemo) => {
    const rewritten = replaceDemoOrigins(text, ORIGINS, PLACEHOLDER) !== text;
    const flagged = demoOriginPattern(ORIGINS).test(text);
    expect(rewritten).toBe(isDemo);
    expect(flagged).toBe(isDemo);
  });

  it('the final check flags a sentence-ending demo link, and passes a longer host', () => {
    const sentence = 'Read it at https://demo.example.';
    expect(addressProblems(sentence, [], MEDIA, DEMO)).toContain('a link still names the demo');
    expect(addressProblems('Read https://demo.example.com', [], MEDIA, DEMO)).toEqual([]);
  });
});
