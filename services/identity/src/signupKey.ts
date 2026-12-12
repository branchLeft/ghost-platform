import { createHash } from 'node:crypto';

/** The sign-up key: the SHA-256 of a visitor's subject (the identity service's
 * own id for them), as 64 lower-case hex digits. The portal's sign-up function
 * stores it in the placeholder `pending:<key>` and computes it in SQL as
 * `encode(sha256(convert_to(subject, 'UTF8')), 'hex')`: the UTF-8 bytes of the
 * subject, with nothing trimmed or folded. This is the same function, so the
 * command that attaches a login can find the visitor a stored key stands for
 * without ever being given the subject. */
export function signupKeyOf(subject: string): string {
  return createHash('sha256').update(subject, 'utf8').digest('hex');
}

const SIGNUP_KEY = /^[0-9a-f]{64}$/;

/** True only for a whole key: exactly 64 lower-case hex digits. Not the stored
 * placeholder, not a prefix, not another case. */
export function isSignupKey(value: unknown): value is string {
  return typeof value === 'string' && SIGNUP_KEY.test(value);
}
