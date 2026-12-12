import { describe, expect, it } from 'vitest';
import { isSignupKey, signupKeyOf } from '../src/signupKey.js';

// The key is the sign-up function's own: SHA-256 of the subject's UTF-8 bytes,
// lower-case hex, with nothing trimmed or folded. The vectors were made with
// `openssl dgst -sha256`, and the local proof compares the function with
// PostgreSQL's own `encode(sha256(convert_to(subject, 'UTF8')), 'hex')`.
describe('signupKeyOf', () => {
  it('is the SHA-256 of the subject, lower-case hex', () => {
    expect(signupKeyOf('403681821151199235')).toBe(
      '9444cfc2e99963264bd719e3ff065e06cfd9a5e7e32c695f534e798c04b51134'
    );
  });

  it('hashes the UTF-8 bytes, so a non-ASCII subject is the same as the database makes it', () => {
    expect(signupKeyOf('é-subject')).toBe(
      'b7df754e34ccd28e32d9c922949b3cae57c1368675460bbf1f080b5bac57b139'
    );
  });

  it('trims and folds nothing', () => {
    expect(signupKeyOf(' 1')).not.toBe(signupKeyOf('1'));
    expect(signupKeyOf('A')).not.toBe(signupKeyOf('a'));
  });
});

describe('isSignupKey', () => {
  const good = signupKeyOf('x');

  it('accepts exactly 64 lower-case hex digits', () => {
    expect(isSignupKey(good)).toBe(true);
  });

  it.each([
    ['upper case', good.toUpperCase()],
    ['one short', good.slice(1)],
    ['one long', `${good}0`],
    ['the stored placeholder', `pending:${good}`],
    ['surrounding space', ` ${good}`],
    ['a trailing newline', `${good}\n`],
    ['empty', ''],
  ])('refuses %s', (_name, value) => {
    expect(isSignupKey(value)).toBe(false);
  });

  it('refuses a value that is not a string', () => {
    expect(isSignupKey(undefined)).toBe(false);
    expect(isSignupKey(12)).toBe(false);
  });
});
