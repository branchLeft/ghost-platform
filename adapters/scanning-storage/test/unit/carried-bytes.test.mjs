import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { carriesFileBytes } = require('../../src/carried-bytes.js');

describe('carriesFileBytes', () => {
  it.each([
    ['a plain data address', 'data:image/png;base64,AAAA'],
    ['upper-case word and type', 'DATA:image/jpeg,xx'],
    ['numeric references', '&#100;&#97;&#116;&#97;&colon;image/png,x'],
    ['hex reference with no semicolon', 'd&#x61;ta&#58;image/png,x'],
    ['named references', 'data&colon;image/png&comma;x'],
    ['style-sheet escape', '\\64 ata:image/png,x'],
    ['control character inside the word', 'da\tta:image/png,x'],
    ['no type', 'data:,hello'],
    ['in a style', 'style="background:url(data:image/gif;base64,R0lGOD)"'],
    ['inside JSON inside a string', '{"a":"data:image/png,abc"}'],
    ['inside a list in JSON', '["x", "data:text/plain;charset=utf8,hi"]'],
    ['in text that starts like JSON but is not', '{ "a": data:image/png,x'],
  ])('is true for %s', (_name, text) => {
    expect(carriesFileBytes(text)).toBe(true);
  });

  it.each([
    ['prose', 'The data: what we know, and what we do not'],
    ['a number after the colon', 'Census data:2021, ward by ward'],
    ['a space before the comma', 'data: and/or, figures'],
    ['an address containing the word', 'https://example.com/?q=data:report'],
    ['a longer word ending in data', 'metadata:image/png,x'],
    ['a comma with nothing after it', 'data:image/png,'],
    ['a comma followed only by spaces', 'data:image/png,   '],
    ['an escaped word in JSON code', '{"code":"a \\\\u0064ata:image/png,x"}'],
    ['plain text', 'hello, world'],
    ['a reference to NUL', 'd&#0;ata:image/png,x'],
    ['a reference past the last code point', 'd&#x110000;ata:image/png,x'],
    ['a reference to a surrogate', 'd&#xD800;ata:image/png,x'],
    ['a reference too large to be a number', 'd&#xFFFFFFFFFFFFFFFFFFFF;ata:image/png,x'],
    ['a data word followed by parameters and no comma', 'data:a;b data:c;d'],
    ['a cached delimiter that is not a comma', 'data:;data:;<'],
    ['blank text', '   '],
    ['a list with no address in it', '["x", "y"]'],
  ])('is false for %s', (_name, text) => {
    expect(carriesFileBytes(text)).toBe(false);
  });

  it('answers false for values with no text', () => {
    expect(carriesFileBytes(null)).toBe(false);
    expect(carriesFileBytes(12)).toBe(false);
    expect(carriesFileBytes({})).toBe(false);
  });

  it('answers true beyond 200 levels of nesting', () => {
    let deep = {};
    let cur = deep;
    for (let i = 0; i < 300; i++) {
      cur.a = {};
      cur = cur.a;
    }
    expect(carriesFileBytes(deep)).toBe(true);
  });

  it('never throws, and answers true when a value cannot be read', () => {
    const hostile = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error('no keys');
        },
      }
    );
    expect(carriesFileBytes(hostile)).toBe(true);
  });

  it('reads an 8 MB post in under a second', () => {
    const big = 'x '.repeat(4_000_000) + 'data:image/png,a';
    const started = Date.now();
    expect(carriesFileBytes(big)).toBe(true);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
