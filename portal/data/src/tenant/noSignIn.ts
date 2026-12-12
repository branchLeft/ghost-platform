/** The mark of a register row no sign-in can reach; see `scopeForOrganisation`. */
export const NO_SIGN_IN_ORG_PREFIX = 'none:';

export function isNoSignInOrganisation(organisationId: string): boolean {
  return organisationId.startsWith(NO_SIGN_IN_ORG_PREFIX);
}
