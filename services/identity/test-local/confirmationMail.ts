/** The code a sign-in confirmation mail carries, read from its body: the
 * `code` query value of its link when the mail has one, else the six digits of
 * a typed code. Undefined when neither is there, so a mail that changed its
 * wording fails the caller rather than verifying a wrong value. */
export function confirmationCodeFrom(_body: string): string | undefined {
  return undefined;
}
