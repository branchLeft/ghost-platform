import { createHash } from 'node:crypto';
import { UNIQUE_VIOLATION, readDatabaseError } from './databaseError.js';
import { InvalidTenantNameError, TenantNameTakenError, normaliseTenantName } from './tenantName.js';

// The front door's own module imports this file and not the tenant-name module, which
// the register's other writer shares: the boundary test keeps its imports narrow.
export { InvalidTenantNameError, TenantNameTakenError };

/** The stored form of the name a visitor chose, or `InvalidTenantNameError`. */
export function parseSignupName(value: unknown): string {
  return normaliseTenantName(value);
}

/**
 * The prefix of a sign-up's own mark, held where a tenant's identity organisation would be. A
 * customer keeps the login they signed up with, in the organisation every customer shares, so no
 * organisation of their own is ever made and the mark is what their sign-in finds them by.
 */
export const PENDING_ORGANISATION_PREFIX = 'pending:';

/** The key of a sign-up: the SHA-256 of the verified subject's UTF-8 bytes, 64 lower-case hex characters. */
export function signupKeyFor(subject: string): string {
  return createHash('sha256').update(subject, 'utf8').digest('hex');
}

/**
 * The mark `portal.accept_signup` stores as the identity organisation: `pending:` and the subject's
 * signup key. The tenant portal recomputes it to find a signed-in customer's tenant, so the exact
 * format is pinned by a test against the database function's own output.
 */
export function pendingOrganisationFor(subject: string): string {
  return `${PENDING_ORGANISATION_PREFIX}${signupKeyFor(subject)}`;
}

const PENDING_ORGANISATION = /^pending:[0-9a-f]{64}$/;

/** True for exactly the mark's format, and for no real organisation id. */
export function isPendingOrganisation(value: unknown): value is string {
  return typeof value === 'string' && PENDING_ORGANISATION.test(value);
}

/** What a sign-up came to: a new record, or the same sign-up arriving again. */
export type SignupOutcome = 'created' | 'repeat';

/** The longest subject the sign-up accepts: the identity service's own id, never free text. */
export const SIGNUP_SUBJECT_MAX = 255;

/** The sign-up has no usable identity. Carries nothing of the value. */
export class InvalidSignupError extends Error {
  constructor() {
    super('the sign-up has no usable identity');
    this.name = 'InvalidSignupError';
  }
}

/** The name is one the platform keeps for itself, or reads as one. Carries no name. */
export class TenantNameReservedError extends Error {
  constructor() {
    super('that tenant name is reserved');
    this.name = 'TenantNameReservedError';
  }
}

/** The name reads as another held name once case, hyphens and look-alike characters are set aside. Carries no name. */
export class TenantNameLookalikeError extends Error {
  constructor() {
    super('that tenant name is too like a name already held');
    this.name = 'TenantNameLookalikeError';
  }
}

/** Too many sign-ups are waiting for approval to take another. Carries nothing of the sign-up. */
export class SignupCapacityError extends Error {
  constructor() {
    super('too many sign-ups are waiting for approval');
    this.name = 'SignupCapacityError';
  }
}

/** This identity has asked for its records to be erased, so it may not sign up again. Carries nothing of the sign-up. */
export class SignupErasureOwedError extends Error {
  constructor() {
    super('this identity has asked for its records to be erased');
    this.name = 'SignupErasureOwedError';
  }
}

/** This identity already has an open sign-up under another name. Carries no name. */
export class SignupAlreadyOpenError extends Error {
  constructor() {
    super('this identity already has an open sign-up');
    this.name = 'SignupAlreadyOpenError';
  }
}

export function parseSignupSubject(value: unknown): string {
  if (typeof value !== 'string') throw new InvalidSignupError();
  if (value.trim() === '' || value.length > SIGNUP_SUBJECT_MAX) throw new InvalidSignupError();
  return value;
}

/** The refusal the sign-up function raised, as the error it stands for; the original when it is not one. */
export function signupRefusal(error: unknown): unknown {
  const refused = readDatabaseError(error);
  switch (refused?.constraint) {
    case 'signup_name_reserved':
      return new TenantNameReservedError();
    case 'signup_name_lookalike':
      return new TenantNameLookalikeError();
    case 'signup_capacity':
      return new SignupCapacityError();
    case 'signup_already_open':
      return new SignupAlreadyOpenError();
    case 'signup_erasure_owed':
      return new SignupErasureOwedError();
    case 'signup_subject_known':
      return new InvalidSignupError();
    case 'tenant_register_tenant_name_unique':
      return refused.code === UNIQUE_VIOLATION ? new TenantNameTakenError() : error;
    default:
      return error;
  }
}
