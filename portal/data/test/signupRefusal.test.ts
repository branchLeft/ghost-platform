import { describe, expect, it } from 'vitest';
import {
  InvalidSignupError,
  parseSignupSubject,
  SIGNUP_SUBJECT_MAX,
  SignupAlreadyOpenError,
  SignupCapacityError,
  signupRefusal,
  TenantNameLookalikeError,
  TenantNameReservedError,
  TenantNameTakenError,
} from '../src/signup.js';

/** The driver's error for a refused statement, as the ORM hands it on: wrapped once. */
const refused = (constraint: string | undefined, code = 'P0001'): Error =>
  Object.assign(new Error('Failed query'), {
    cause: Object.assign(new Error('refused'), { code, constraint }),
  });

type ErrorClass = new () => Error;

describe('signupRefusal', () => {
  const named: [string, ErrorClass][] = [
    ['signup_name_reserved', TenantNameReservedError],
    ['signup_name_lookalike', TenantNameLookalikeError],
    ['signup_capacity', SignupCapacityError],
    ['signup_already_open', SignupAlreadyOpenError],
    ['signup_subject_known', InvalidSignupError],
  ];
  for (const [constraint, expected] of named) {
    it(`reads the refusal ${constraint} as ${expected.name}`, () => {
      const error = signupRefusal(refused(constraint));
      expect(error).toBeInstanceOf(expected);
      expect((error as Error).name).toBe(expected.name);
    });
  }

  it('reads a unique violation on the tenant name as a taken name', () => {
    expect(signupRefusal(refused('tenant_register_tenant_name_unique', '23505'))).toBeInstanceOf(
      TenantNameTakenError
    );
  });

  it('hands back the original when the tenant-name constraint is named by any other failure', () => {
    const error = refused('tenant_register_tenant_name_unique', '23514');
    expect(signupRefusal(error)).toBe(error);
  });

  it('hands back the original for a constraint it does not know, and for one it knows only in part', () => {
    for (const constraint of ['tenant_register_pkey', 'signup_capacity_extra', 'SIGNUP_CAPACITY']) {
      const error = refused(constraint, '23505');
      expect(signupRefusal(error)).toBe(error);
    }
  });

  it('hands back the original for a database error that names no constraint', () => {
    const error = refused(undefined, '40001');
    expect(signupRefusal(error)).toBe(error);
  });

  it('hands back what is not a database error untouched, whatever it is', () => {
    const plain = new Error('connection terminated');
    expect(signupRefusal(plain)).toBe(plain);
    // A constraint name alone, with no SQLSTATE beside it, is not the database's word.
    const lookalike = Object.assign(new Error('refused'), { constraint: 'signup_capacity' });
    expect(signupRefusal(lookalike)).toBe(lookalike);
    expect(signupRefusal('signup_capacity')).toBe('signup_capacity');
    expect(signupRefusal(undefined)).toBeUndefined();
  });

  it('puts nothing of the refused statement into the error it returns', () => {
    const source = Object.assign(new Error('Failed query'), {
      cause: Object.assign(new Error('duplicate key value (tenant_name)=(chosen-name)'), {
        code: '23505',
        constraint: 'tenant_register_tenant_name_unique',
        detail: 'Key (tenant_name)=(chosen-name) already exists.',
      }),
    });
    const error = signupRefusal(source) as Error;
    expect(error).toBeInstanceOf(TenantNameTakenError);
    expect(JSON.stringify({ ...error, message: error.message })).not.toContain('chosen-name');
    expect(error.cause).toBeUndefined();
  });
});

describe('parseSignupSubject', () => {
  it('returns a usable subject exactly as given, up to the longest length', () => {
    expect(parseSignupSubject('subject-1')).toBe('subject-1');
    expect(parseSignupSubject(' subject-1 ')).toBe(' subject-1 ');
    const longest = 's'.repeat(SIGNUP_SUBJECT_MAX);
    expect(parseSignupSubject(longest)).toBe(longest);
  });

  it.each([
    ['nothing', undefined],
    ['null', null],
    ['a number', 12345],
    ['an object that prints as a subject', { toString: () => 'subject-1' }],
    ['a list holding one', ['subject-1']],
    ['an empty string', ''],
    ['white space alone', ' \t\n'],
    ['one character over the longest', 's'.repeat(SIGNUP_SUBJECT_MAX + 1)],
  ])('refuses %s, and says nothing of the value', (_what, value) => {
    let thrown: unknown;
    try {
      parseSignupSubject(value);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(InvalidSignupError);
    expect((thrown as Error).message).toBe('the sign-up has no usable identity');
  });
});
