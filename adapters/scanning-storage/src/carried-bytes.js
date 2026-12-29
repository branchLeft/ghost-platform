'use strict';

const MAX_DEPTH = 200;

const NAMED_REFS = { colon: ':', Tab: '\t', NewLine: '\n', comma: ',', semi: ';', sol: '/' };
const NAMED_REF = /&(colon|Tab|NewLine|comma|semi|sol);/g;
const NUMERIC_REF = /&#(?:[xX]([0-9a-fA-F]+)|([0-9]+));?/g;
const CSS_ESCAPE = /\\(?:([0-9a-fA-F]{1,6})[ \t\n\r\f]?|([^\n\r\f0-9a-fA-F])|[\n\r\f])/g;
const CONTROLS = /[\x00-\x1f\x7f]/g;
const TYPE_SUBTYPE = /[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+/y;
const DELIMITER = /[,<>]/g;
const WORD_CHAR = /[a-z0-9]/;

function codePointOrReplacement(n) {
  if (!Number.isFinite(n) || n === 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) {
    return '\ufffd';
  }
  return String.fromCodePoint(n);
}

/**
 * The text as a browser reads it: character references, the six named
 * references the test cares about, style-sheet escapes, then control
 * characters removed (a browser strips them from an address).
 */
function browserForm(text) {
  const named = text.replace(NAMED_REF, (_, name) => NAMED_REFS[name]);
  const numeric = named.replace(NUMERIC_REF, (_, hex, dec) =>
    codePointOrReplacement(hex !== undefined ? parseInt(hex, 16) : parseInt(dec, 10)),
  );
  const escaped = numeric.replace(CSS_ESCAPE, (_, hex, ch) => {
    if (hex !== undefined) return codePointOrReplacement(parseInt(hex, 16));
    return ch === undefined ? '' : ch;
  });
  return escaped.replace(CONTROLS, '');
}

/**
 * True when the text holds a `data:` address: the word not straight after a
 * letter or digit, an optional type/subtype, optional `;` parameters with no
 * comma or angle bracket, then a comma and some character that is not a space.
 * `s` is the lower-cased text; `ctx` caches work across occurrences so that a
 * long text with many occurrences is still read in linear time.
 */
function dataUrlAt(s, at, ctx) {
  let p = at + 5;
  TYPE_SUBTYPE.lastIndex = p;
  const typeMatch = TYPE_SUBTYPE.exec(s);
  if (typeMatch !== null) p = TYPE_SUBTYPE.lastIndex;

  let comma;
  if (s[p] === ',') {
    comma = p;
  } else if (s[p] === ';') {
    comma = nextDelimiter(s, p, ctx);
    if (comma === -1 || s[comma] !== ',') return false;
  } else {
    return false;
  }
  return comma < ctx.lastNonSpace;
}

/** The index of the first `,`, `<` or `>` at or after `from`, or -1. Cached. */
function nextDelimiter(s, from, ctx) {
  const cache = ctx.delimiter;
  if (cache.searchedFrom <= from && (cache.found === -2 || cache.found >= from)) {
    return cache.found === -2 ? -1 : cache.found;
  }
  DELIMITER.lastIndex = from;
  const m = DELIMITER.exec(s);
  cache.searchedFrom = from;
  cache.found = m === null ? -2 : m.index;
  return m === null ? -1 : m.index;
}

function namesDataUrl(text) {
  const s = text.toLowerCase();
  const ctx = {
    lastNonSpace: lastNonSpaceIndex(s),
    delimiter: { searchedFrom: Infinity, found: -2 },
  };
  let at = s.indexOf('data:');
  while (at !== -1) {
    const before = at === 0 ? '' : s[at - 1];
    if (!WORD_CHAR.test(before) && dataUrlAt(s, at, ctx)) return true;
    at = s.indexOf('data:', at + 1);
  }
  return false;
}

function lastNonSpaceIndex(s) {
  for (let i = s.length - 1; i >= 0; i--) {
    if (s[i] !== ' ') return i;
  }
  return -1;
}

function stringCarries(text, depth) {
  if (text[0] === '{' || text[0] === '[') {
    let parsed;
    let isJson = true;
    try {
      parsed = JSON.parse(text);
    } catch {
      isJson = false;
    }
    if (isJson) return carries(parsed, depth + 1);
  }
  return namesDataUrl(text) || namesDataUrl(browserForm(text));
}

function carries(value, depth) {
  if (depth > MAX_DEPTH) return true;
  if (typeof value === 'string') return stringCarries(value, depth);
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) {
    for (const item of value) {
      if (carries(item, depth + 1)) return true;
    }
    return false;
  }
  for (const key of Object.keys(value)) {
    if (stringCarries(key, depth + 1)) return true;
    if (carries(value[key], depth + 1)) return true;
  }
  return false;
}

/**
 * Whether saved content carries a file's bytes inside its text. Never throws:
 * anything that cannot be read answers true, so the refusal fails closed.
 */
function carriesFileBytes(value) {
  try {
    return carries(value, 0);
  } catch {
    return true;
  }
}

module.exports = { carriesFileBytes };
