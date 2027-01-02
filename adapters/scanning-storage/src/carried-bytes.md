# carried-bytes.js

## What it answers

`carriesFileBytes(value)` returns `true` when saved content carries a file's
bytes inside its text, a `data:` address, and `false` otherwise. It never
throws: anything it cannot read answers `true`, so the refusal fails closed.

Nothing calls it yet. It is the test for the two refusals that come after it.

## How it reads

- Objects and lists are walked, keys included. Nesting deeper than 200 levels
  answers `true`.
- A string that starts with `{` or `[` and parses as JSON is walked as JSON
  only, so a code sample in a post is not read as escapes. Ghost keeps post
  content as JSON inside a string.
- Every other string is tested twice: as it is, and in the form a browser
  reads (character references, the named references `&colon;` `&Tab;`
  `&NewLine;` `&comma;` `&semi;` `&sol;`, style-sheet escapes, then control
  characters removed).
- The test: `data:` not straight after a letter or digit, any letter case;
  then an optional `type/subtype`; then optional `;` parameters with no comma
  or angle bracket; then a comma and a character that is not a space somewhere
  after it.

Each occurrence is read in linear time overall, so an 8 MB text answers in
milliseconds.
