import { readFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import * as committed from '../src/signupKey.js';
import { isSignupKey, signupKeyOf } from '../src/signupKey.js';
import { removeSabotageCopies, withCuts } from './sabotage.js';

afterAll(removeSabotageCopies);

// The shared known answers, one JSON file read by this test and by the portal
// database's test (JSON, not TypeScript: that test's CI job installs no tsconfig
// for this folder). Each key was made with `shasum -a 256` on the exact bytes.
interface SignupKeyVector {
  readonly name: string;
  readonly subject: string;
  readonly key: string;
}
const SIGNUP_KEY_VECTORS: readonly SignupKeyVector[] = JSON.parse(
  readFileSync(new URL('./signupKeyVectors.json', import.meta.url), 'utf8')
);

// The key is the sign-up function's own: SHA-256 of the subject's UTF-8 bytes,
// lower-case hex, with nothing trimmed or folded. The same list holds the
// database side's own test of the stored placeholder to the same answers.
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

describe('the known answers', () => {
  it.each(SIGNUP_KEY_VECTORS.map((v) => [v.name, v.subject, v.key] as const))(
    'hashes %s as the database function does',
    (_name, subject, key) => {
      expect(signupKeyOf(subject)).toBe(key);
    }
  );
});

describe('sabotage: a changed hash rule turns the known answers red', () => {
  type Module = typeof committed;
  const wrong = async (from: string, to: string): Promise<string[]> => {
    const module = await withCuts<Module>([{ file: 'signupKey.ts', from, to }], 'signupKey.ts');
    return SIGNUP_KEY_VECTORS.filter((v) => module.signupKeyOf(v.subject) !== v.key).map(
      (v) => v.name
    );
  };

  it('holds as committed', () => {
    expect(SIGNUP_KEY_VECTORS.filter((v) => signupKeyOf(v.subject) !== v.key)).toEqual([]);
  });

  it.each([
    ['folding to lower case', ".update(subject, 'utf8')", ".update(subject.toLowerCase(), 'utf8')"],
    ['trimming', ".update(subject, 'utf8')", ".update(subject.trim(), 'utf8')"],
    ['normalising', ".update(subject, 'utf8')", ".update(subject.normalize('NFC'), 'utf8')"],
    ['another encoding', ".update(subject, 'utf8')", ".update(subject, 'utf16le')"],
    ['another digest', "createHash('sha256')", "createHash('sha512')"],
    ['upper-case hex', ".digest('hex')", ".digest('hex').toUpperCase()"],
    ['a prefix', ".digest('hex')", ".digest('hex').slice(0, 63)"],
  ])('with %s, at least one known answer is wrong', async (_name, from, to) => {
    expect((await wrong(from, to)).length).toBeGreaterThan(0);
  });

  it('with folding to lower case, the upper-case answer is the one that fails', async () => {
    expect(
      await wrong(".update(subject, 'utf8')", ".update(subject.toLowerCase(), 'utf8')")
    ).toEqual(['upper case is not folded to lower']);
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
