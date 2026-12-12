/**
 * The mark of a register row that no sign-in can reach. A row whose identity
 * organisation starts with this is a tenant that exists and runs but has no
 * login (the estate's own test tenant has one). No identity organisation id can
 * start with it, so the lookup that turns a signed-in organisation into a tenant
 * refuses it before the database is asked, and a token is never admitted for it.
 */
export const NO_SIGN_IN_ORG_PREFIX = 'none:';

/** True when `organisationId` is the mark of a row that cannot be signed in to. */
export function isNoSignInOrganisation(organisationId: string): boolean {
  return organisationId.startsWith(NO_SIGN_IN_ORG_PREFIX);
}
